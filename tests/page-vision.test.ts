import { expect, it, vi } from "vitest";
import { runPageVision, mergePageVisionEntries } from "../src/providers/page-vision.js";
import { OpenAIProvider } from "../src/providers/openai.js";
import { validateMessage, resultResponse } from "../src/shared/validation.js";
import { DEFAULT_SETTINGS, type TranslationEntry } from "../src/shared/contracts.js";
import { styleFor } from "../src/providers/response.js";
import { appendOrphanGroups, groupTranslationEntries, type TranslationGroup } from "../src/render/groups.js";
import { makeRequest } from "./helpers/provider.js";

const settings = { ...DEFAULT_SETTINGS, debug: true, provider: "openai" as const };
const image = { width: 1000, height: 2000 } as ImageData;
const blocks = [{ ...makeRequest().blocks[0], id: 7, rect: { x: 10, y: 20, w: 100, h: 100 } }];

it("does not publish transcripts, server URLs or raw replies to the reader outside debug mode", async () => {
  const dataset: Record<string,string> = {};
  vi.stubGlobal("document", { documentElement: { dataset } });
  try {
    await runPageVision(image, [], { ...settings, debug: false }, { request: async () => ({
      lines: [{ en: "PRIVATE", zh: "保密", kind: "dialogue", box: [200, 500, 100, 40] }]
    }) });
    expect(dataset.mlVision ?? "").not.toMatch(/PRIVATE|api\.openai|保密/);
  } finally { vi.unstubAllGlobals(); }
});

it("stops page retries when the reader recycles the image", async () => {
  const controller = new AbortController();
  const request = vi.fn(async () => { controller.abort(); return { lines: [] }; });
  const result = await runPageVision(image, [], settings, { request, signal: controller.signal });
  expect(request).toHaveBeenCalledOnce();
  expect(result.entries).toEqual([]);
});

it("keeps a word split by a line break out of final copy when the break leaked into Chinese", async () => {
  const result = await runPageVision(image, [], settings, { request: async () => ({lines:[
    { kind: "dialogue", en: "AN EXAM-INATION!", zh: "一场考—试！", box: [300, 400, 100, 80] }
  ]}) });
  expect(result.blocks).toHaveLength(1);
  expect(result.entries).toEqual([]);
});

it.each(["bridge", "openai"] as const)("keeps each bubble, caption and small sound effect in %s", async provider => {
  const lines = [
    { en: "THREE DAYS LATER", zh: "三天后", kind: "caption", box: [30, 15, 155, 30] },
    { en: "WE'VE ONLY BEEN SEARCHING FOR THREE DAYS!", zh: "我们才找了三天啊！", box: [800, 440, 145, 80] },
    { en: "SQUEAK", zh: "吱呀", kind: "sfx", box: [41, 700, 25, 9], slant: 12, weight: 700 }
  ];
  const found = await runPageVision(image, [], { ...settings, provider }, { request: async () => ({ lines }) });
  expect(found.entries.map(e => e.translatedText)).toEqual(["三天后", "我们才找了三天啊！", "吱呀"]);
  expect(found.entries[2].style).toMatchObject({ slant: 12, weight: 700 });
  expect(found.blocks[2]).toMatchObject({ forcePlate: false, rect: { x: 41, y: 1400, w: 25, h: 18 } });
});

it("retains the missing transcription's location for repair without drawing a placeholder", async () => {
  const lines = [{ en: "Wait for me!", zh: "", box: [800, 440, 145, 80] }];
  const found = await runPageVision(image, [], settings, { request: async () => ({ lines }) });
  expect(found.entries).toHaveLength(0);
  expect(found.blocks).toMatchObject([{ sourceText: "Wait for me!", rect: { x: 800, y: 880, w: 145, h: 160 } }]);
});

async function sendPage(bytes: number[], ...responses: (Response | Error)[]) {
  let calls = 0;
  const dataset: Record<string, string> = {};
  const blob = new Blob([Uint8Array.from(bytes)], { type: "image/gif" });
  const canvas = {
    getContext: () => ({ fillRect: vi.fn(), drawImage: vi.fn() }),
    toBlob: vi.fn((done: BlobCallback) => done(blob))
  };
  let url = "";
  const provider = new OpenAIProvider({ kind: "openai", id: "test", baseUrl: "https://example.test", model: "test",
    batchSize: 1, concurrency: 1, maxTextLength: 12000, timeoutMs: 1000, enabled: true }, {
    getApiKey: async () => "mock-key",
    fetchImpl: async (_, init) => {
      url = JSON.parse(String(init?.body)).messages[1].content[1].image_url.url;
      const response = responses[Math.min(calls++, responses.length - 1)];
      if (response instanceof Error) throw response;
      return response.clone();
    }
  });
  vi.stubGlobal("document", { documentElement: { dataset }, createElement: () => canvas });
  vi.stubGlobal("createImageBitmap", async () => ({ close: vi.fn() }));
  vi.stubGlobal("FileReader", class {
    result = "";
    onload?: () => void;
    async readAsDataURL(file: Blob) {
      this.result = `data:${file.type};base64,${Buffer.from(await file.arrayBuffer()).toString("base64")}`;
      this.onload?.();
    }
  });
  vi.stubGlobal("chrome", { runtime: { sendMessage: async (message: unknown) => {
    if (!validateMessage(message) || message.type !== "ML_PAGE_VISION" || message.payload.kind !== "page-vision") return;
    return resultResponse(message.requestId, await provider.pageVision(message.payload.image_url.url, message.payload.prompt, []));
  } } });
  try {
    const result = await runPageVision(image, blocks, settings);
    return { calls, url, canvas, result, details: JSON.parse(dataset.mlVision) };
  } finally { vi.unstubAllGlobals(); }
}

const dialogue = () => Response.json({ lines: [{ en: "Hi", zh: "你好", box: [200, 200, 35, 10] }] });

it("keeps the second fetch at 1600px and redacts the failed attempt", async () => {
  const { calls, canvas, details } = await sendPage([255, 216], new TypeError("mock-key " + "x".repeat(250)), dialogue());
  expect(calls).toBe(2);
  expect(canvas).toMatchObject({ width: 800, height: 1600 });
  expect(canvas.toBlob).toHaveBeenLastCalledWith(expect.any(Function), "image/jpeg", 0.85);
  expect(details.attemptErrors).toEqual([{ name: "TypeError", message: "[redacted] " + "x".repeat(69) }]);
  expect(details).toMatchObject({ added: 1, parseError: null, error: { name: "TypeError", kind: "network",
    message: "[redacted] " + "x".repeat(189) } });
});

it("returns no additions after repeated fetch failures and records the first and final errors", async () => {
  const { calls, result, details } = await sendPage([255, 216], new DOMException("aborted", "AbortError"), new DOMException("late", "TimeoutError"));
  expect(calls).toBe(3);
  expect(result.blocks).toEqual([]);
  expect(details).toMatchObject({ status: null, parseError: "vision-failed-after-3", endpoint: "https://example.test/chat/completions",
    model: "test", attempts: 3, firstError: { kind: "abort" }, error: { name: "TimeoutError", message: "late", kind: "timeout" } });
});

it("adds dialogue on first success without a retry", async () => {
  const { calls, result, details } = await sendPage([255, 216], dialogue());
  expect(calls).toBe(1);
  expect(result.stats.added).toBe(1);
  expect(details).toMatchObject({ added: 1, endpoint: "https://example.test/chat/completions", model: "test" });
});

it("labels JPEG bytes from the canvas and records the provider response", async () => {
  const body = JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: '{"lines":[]}' } }] });
  const { url, canvas, details } = await sendPage([0xff, 0xd8, 0xff, 0xe0], new Response(body));
  expect(url).toBe("data:image/jpeg;base64,/9j/4A==");
  expect(canvas).toMatchObject({ width: 500, height: 1000 });
  expect(canvas.toBlob).toHaveBeenLastCalledWith(expect.any(Function), "image/jpeg", 0.8);
  expect(details).toMatchObject({ requestBytes: 4, mime: "image/jpeg", status: 200, responseHead: body,
    finishReason: "stop", parseError: "vision-failed-after-3", rawLength: 12 });
});

it("labels PNG bytes and diagnoses an empty 200 response", async () => {
  const { url, details } = await sendPage([0x89, 0x50, 0x4e, 0x47], new Response(""));
  expect(url).toBe("data:image/png;base64,iVBORw==");
  expect(details).toMatchObject({ mime: "image/png", status: 200, rawLength: 0, parseError: "vision-failed-after-3" });
});

it("reports a non-200 response without throwing or adding dialogue", async () => {
  const { url, result, details } = await sendPage([0x52, 0x49, 0x46, 0x46], new Response("x".repeat(250), { status: 429 }));
  expect(url).toMatch(/^data:image\/webp;/);
  expect(result.blocks).toEqual([]);
  expect(details).toMatchObject({ status: 429, responseHead: "x".repeat(200), error: { kind: "http" }, parseError: "vision-failed-after-3" });
});

const match = { en: "Hello", zh: "你好", box: [10, 10, 45, 50] };
const crop: TranslationEntry = { id: 7, blockId: 7, textRect: blocks[0].rect, sourceText: "Hello", translatedText: "您好",
  status: "translated", style: styleFor(blocks[0]), confidence: 1, overflow: false };

it("keeps a more precise page box separate until its translation wins", async () => {
  const result = await runPageVision(image, blocks, settings, {
    request: async () => ({ lines: [{ ...match, box: [10, 10, 75, 50] }] })
  });
  expect(result.refinements.get(7)).toMatchObject({ id: 7, source: "vision", forcePlate: true,
    rect: { x: 10, y: 20, w: 75, h: 100 } });
  expect(blocks[0].rect.w).toBe(100);
  expect(result.blocks).toEqual([]);
});

it("keeps two disjoint replies inside one coarse crop in either order without duplicating a repeated box", async () => {
  const top = { en: "Ready?", zh: "准备好了吗？", box: [10, 10, 100, 25] };
  const bottom = { en: "Go!", zh: "走！", box: [10, 35, 100, 25] };
  for (const [first, second] of [[top, bottom], [bottom, top]]) {
    const result = await runPageVision(image, blocks, settings, {
      reservedId: 27, request: async () => ({ lines: [first, first, second, second] })
    });
    expect(result.entries.map(item => [item.blockId, item.translatedText])).toEqual([[7, first.zh], [28, second.zh]]);
    expect(result.stats).toMatchObject({ matched: 3, backfilled: 1, added: 1 });
    expect(result.refinements.get(7)?.rect).toEqual({ x: 10, y: first.box[1] * 2, w: 100, h: 50 });
    expect(result.blocks[0].rect).toEqual({ x: 10, y: second.box[1] * 2, w: 100, h: 50 });
    // A late translation of the unsplit crop would paint the two replies on top of each other.
    const page = { entries: [{ ...crop, sourceText: "Ready? Go!", translatedText: "准备好了吗？走！" }] };
    const filled = mergePageVisionEntries(page, result.entries, result.splitBlockIds);
    expect(filled).toEqual(new Set([7, 28]));
    expect(page.entries.map(entry => entry.translatedText)).toEqual([first.zh, second.zh]);
    expect(blocks[0].rect.h).toBe(100);
  }
});

it("does not split overlapping corrections that refer to the same coarse crop", async () => {
  const lines = [{ ...match, box: [10, 10, 100, 28] }, { ...match, box: [10, 24, 100, 30] }];
  const result = await runPageVision(image, blocks, settings, { request: async () => ({ lines }) });
  expect(result.entries).toHaveLength(1);
  expect(result.stats).toMatchObject({ matched: 2, backfilled: 1, added: 0 });
});

it("keeps the smaller reply dark and separate when the two replies divide an inverted crop 60/40", async () => {
  const top = { en: "Ready?", zh: "准备好了吗？", box: [10, 10, 100, 30] };
  const bottom = { en: "Go!", zh: "走！", box: [10, 40, 100, 20] };
  const colors = { foreground: "#ffffff", background: "#141414", inverted: true };
  for (const lines of [[top, bottom], [bottom, top]]) {
    const result = await runPageVision(image, [{ ...blocks[0], ...colors }], settings, {
      request: async () => ({ lines })
    });
    expect(result.splitBlockIds).toEqual(new Set([7]));
    expect(result.refinements.get(7)).toMatchObject({ ...colors, forcePlate: false });
    expect(result.blocks).toMatchObject([{ ...colors, forcePlate: false, rect: { y: 80, h: 40 } }]);
    const page = { entries: [{ ...crop, translatedText: "准备好了吗？走！" }] };
    mergePageVisionEntries(page, result.entries, result.splitBlockIds);
    expect(page.entries.map(entry => entry.translatedText).sort()).toEqual([top.zh, bottom.zh].sort());
  }
});

it("prefers transcribed vision text over a longer crop with no source in either response order", async () => {
  const empty = { ...crop, sourceText: "  ", translatedText: "你好啊" };
  for (const renderEntries of [[], [empty]]) {
    const result = await runPageVision(image, blocks, settings, { renderEntries, request: async () => ({ lines: [match] }) });
    const page = { entries: [empty] };
    expect(mergePageVisionEntries(page, result.entries)).toEqual(new Set([7]));
    expect(page.entries).toMatchObject([{ sourceText: match.en, translatedText: match.zh }]);
    expect(mergePageVisionEntries(page, [empty]).size).toBe(0);
    expect(page.entries[0].sourceText).toBe(match.en);
  }
  const page = { entries: [empty] };
  mergePageVisionEntries(page, []);
  expect(page.entries).toEqual([empty]); // Retain the renderer's explicit no-text reason.
});

it("uses the strongest overlapping candidate and replaces all stale geometry together", async () => {
  const rect = { x: 10, y: 20, w: 75, h: 100 };
  const prior = { ...rect, x: 13, w: 72 };
  const near = { ...blocks[0], id: 8, rect: prior, layoutRect: prior, anchorRect: prior, eraseRect: blocks[0].rect,
    source: "bubble" as const, textLikelihood: 0.03 };
  const request = async () => ({ lines: [{ ...match, box: [10, 10, 75, 50] }] });
  for (const existing of [[blocks[0], near], [near, blocks[0]]]) {
    const result = await runPageVision(image, existing, settings, { request });
    expect(result.entries.map(entry => entry.blockId)).toEqual([near.id]);
    const refined = result.refinements.get(near.id)!;
    expect(refined).toMatchObject({ rect, layoutRect: rect, anchorRect: rect, strokeMask: { bounds: rect } });
    expect(refined.eraseRect).toBeUndefined();
    expect(refined.textLikelihood).toBeUndefined();
    expect(near.rect).toEqual(prior);
    expect(near.eraseRect).toEqual(blocks[0].rect);
  }
  const manual = await runPageVision(image, [{ ...near, manual: true }], settings, { request });
  expect(manual.refinements.size).toBe(0);
});

it("translates a skipped page entry from one exact vision box before rendering", async () => {
  const skipped: TranslationEntry = { ...crop, sourceText: "", translatedText: "", status: "skipped" };
  const page = { entries: [skipped] };
  const result = await runPageVision(image, blocks, settings, { renderEntries: page.entries,
    request: async () => ({ lines: [{ ...match, box: [10, 10, 100, 50] }] }) });
  expect(result.entries).toMatchObject([{ blockId: 7, sourceText: match.en, translatedText: match.zh }]);
  expect(skipped.status).toBe("skipped");
  mergePageVisionEntries(page, result.entries);
  expect(page.entries).toMatchObject([{ blockId: 7, status: "translated", sourceText: match.en, translatedText: match.zh }]);
  expect(groupTranslationEntries(blocks, page.entries)).toMatchObject([{ text: match.zh }]);
});

it("backfills missing or skipped crop entries once and groups them for normal rendering", async () => {
  const cases: TranslationEntry[][] = [[], [{ ...crop, status: "skipped", translatedText: "  " }]];
  for (const crops of cases) {
    const result = await runPageVision(image, blocks, settings, { renderEntries: crops, request: async () => ({ lines: [match, match] }) });
    const page = { entries: crops };
    expect(mergePageVisionEntries(page, result.entries)).toEqual(new Set([7]));
    const { entries } = page;
    expect(result.stats).toMatchObject({ matched: 2, backfilled: 1, added: 0 });
    expect(result.blocks).toEqual([]);
    expect(entries).toMatchObject([{ blockId: 7, textRect: blocks[0].rect, translatedText: "你好", status: "translated", warning: "page-vision-backfill" }]);
    expect(groupTranslationEntries(blocks, entries)).toMatchObject([{ text: "你好", anchorRect: blocks[0].rect }]);
  }
});

it("replaces nonempty skipped text without changing an unmatched entry", async () => {
  const skipped: TranslationEntry = { ...crop, status: "skipped", warning: "provider-skipped", translatedText: "Hello" };
  const unmatched = { ...crop, id: 8, blockId: 8 };
  const entries = [skipped, unmatched];
  const result = await runPageVision(image, blocks, settings, { renderEntries: entries, request: async () => ({ lines: [match] }) });
  const page = { entries };
  expect(mergePageVisionEntries(page, result.entries)).toEqual(new Set([7]));
  expect(page.entries).toEqual([{ ...crop, translatedText: match.zh, warning: "page-vision-backfill" }, unmatched]);
  expect(skipped.status).toBe("skipped");
  expect(result.stats.backfilled).toBe(1);
});

it("leaves the entire block alone when a later entry is translated even if blank", async () => {
  const entries: TranslationEntry[] = [
    { ...crop, status: "skipped", warning: "duplicate-fragment", translatedText: "" },
    { ...crop, translatedText: "  " }
  ];
  const before = structuredClone(entries);
  const result = await runPageVision(image, blocks, settings, { renderEntries: entries, request: async () => ({ lines: [match] }) });
  const page = { entries };
  expect(mergePageVisionEntries(page, result.entries).size).toBe(0);
  expect(page.entries).toEqual([before[1]]);
  expect(entries).toEqual(before);
  expect(result.stats.backfilled).toBe(0);
});

it("retains a missing entry exactly once across empty and skipped crop updates", async () => {
  const result = await runPageVision(image, blocks, settings, { request: async () => ({ lines: [match] }) });
  const page: { entries: TranslationEntry[] } = { entries: [] };
  page.entries.push({ ...crop, status: "skipped" });
  mergePageVisionEntries(page, result.entries);
  expect(mergePageVisionEntries(page, result.entries).size).toBe(0);
  expect(page.entries).toMatchObject([{ blockId: 7, status: "translated", translatedText: match.zh, warning: "page-vision-backfill" }]);
  expect(result.stats.backfilled).toBe(1);
});

it("preserves a crop translation even when vision finishes first", async () => {
  const result = await runPageVision(image, blocks, settings, { request: async () => ({ lines: [match] }) });
  const page = { entries: [crop] };
  expect(mergePageVisionEntries(page, result.entries).size).toBe(0);
  expect(page.entries).toEqual([crop]);
  expect(result.stats).toMatchObject({ matched: 1, backfilled: 1, added: 0 });
});

it("uses the final skipped crop even if a provisional translation existed during vision", async () => {
  const page = { entries: [crop] };
  const result = await runPageVision(image, blocks, settings, { request: async () => ({ lines: [match] }) });
  page.entries = [{ ...crop, status: "skipped", sourceText: "", translatedText: "" }];
  mergePageVisionEntries(page, result.entries);
  expect(page.entries).toMatchObject([{ blockId: 7, status: "translated", translatedText: match.zh }]);
});

it("adds an unmatched line at exactly 600 square pixels", async () => {
  const request = async () => ({ lines: [{ ...match, box: [400, 500, 30, 10] }] });
  const result = await runPageVision(image, blocks, settings, { request });
  expect(result.blocks).toMatchObject([{ id: 8, rect: { w: 30, h: 20 } }]);
  expect(result.entries).toMatchObject([{ blockId: 8, warning: "page-vision" }]);
  expect(result.stats).toMatchObject({ matched: 0, backfilled: 0, added: 1 });
});

it("matches an IoU of 0.45 and adds just the missing dialogue at original resolution", async () => {
  const request = vi.fn(async () => JSON.stringify({ lines: [
    { en: "KNOWN", zh: "已知", box: [10, 10, 45, 50] },
    { en: "MY GREAT-GRANDMOTHER ... MADOKA", zh: "我的曾祖母……小圆", box: [750, 800, 100, 75] }
  ] }));
  const result = await runPageVision(image, blocks, settings, { request });
  expect(request).toHaveBeenCalledOnce();
  expect(result.stats).toEqual({ attempted: 1, matched: 1, backfilled: 1, added: 1 });
  const rect = { x: 750, y: 1600, w: 100, h: 150 };
  expect(result.blocks).toMatchObject([{ id: 8, source: "vision", sourceText: "MY GREAT-GRANDMOTHER ... MADOKA", rect }]);
  expect(result.entries).toMatchObject([{ blockId: 7, warning: "page-vision-backfill" },
    { blockId: 8, translatedText: "我的曾祖母……小圆", status: "translated", warning: "page-vision" }]);
  const groups: TranslationGroup[] = [];
  appendOrphanGroups(groups, result.blocks, result.entries, new Set());
  expect(groups).toMatchObject([{ orphan: true, anchorRect: rect }]);
});

async function inspectVision(raw: string | (() => Promise<unknown>), renderEntries: TranslationEntry[] = [], existing = blocks) {
  const dataset: Record<string, string> = {};
  vi.stubGlobal("document", { documentElement: { dataset } });
  try {
    const result = await runPageVision(image, existing, settings, { renderEntries, request: typeof raw === "string" ? async () => raw : raw });
    const page = { entries: renderEntries };
    mergePageVisionEntries(page, result.entries);
    expect(dataset.mlVision).toBeDefined();
    expect(dataset.mlVision.length).toBeLessThanOrEqual(4000);
    return { result, page, details: JSON.parse(dataset.mlVision) };
  } finally { vi.unstubAllGlobals(); }
}

it("merges a skipped crop and reports its backfill", async () => {
  const skipped: TranslationEntry = { ...crop, status: "skipped", translatedText: "" };
  const { details, page } = await inspectVision(JSON.stringify({ lines: [match] }), [skipped]);
  expect(page.entries).toMatchObject([{ status: "translated", translatedText: match.zh }]);
  expect(details).toMatchObject({ backfilled: 1, merged: 1, backfillSamples: [{ blockId: 7, en: match.en, zh: match.zh }] });
});

it("keeps one translated page entry and reports one merge across repeated vision updates", async () => {
  const dataset: Record<string, string> = {};
  vi.stubGlobal("document", { documentElement: { dataset } });
  try {
    const skipped: TranslationEntry = { ...crop, status: "skipped", sourceText: "", translatedText: "" };
    const page = { entries: [skipped] };
    const vision = await runPageVision(image, blocks, settings, { request: async () => ({ lines: [match] }) });
    for (let pass = 0; pass < 2; pass++) {
      mergePageVisionEntries(page, vision.entries);
      expect(page.entries).toHaveLength(1);
      expect(page.entries[0]).toMatchObject({ blockId: 7, status: "translated", translatedText: match.zh });
      expect(JSON.parse(dataset.mlVision)).toMatchObject({ backfilled: 1, merged: 1 });
    }
  } finally { vi.unstubAllGlobals(); }
});

it("keeps the longest translation for a block regardless of crop and vision order", () => {
  const longer = { ...crop, translatedText: "您好，欢迎回来" };
  const page = { entries: [crop] };
  expect(mergePageVisionEntries(page, [longer])).toEqual(new Set([7]));
  expect(mergePageVisionEntries(page, [crop]).size).toBe(0);
  expect(page.entries).toEqual([longer]);
});

it("immediately inserts six missing translations and samples only the first three", async () => {
  const existing = Array.from({ length: 6 }, (_, i) => ({ ...blocks[0], id: 7 + i, rect: { ...blocks[0].rect, x: 10 + i * 120 } }));
  const lines = existing.map(({ id, rect }) => ({ ...match, en: `Line ${id}`, box: [rect.x, 10, 100, 50] }));
  const { details, page } = await inspectVision(JSON.stringify({ lines }), [], existing);
  expect(page.entries).toMatchObject(existing.map(({ id }) => ({ blockId: id, status: "translated", translatedText: match.zh })));
  expect(details).toMatchObject({ backfilled: 6, merged: 6, rejectedIou: 0, added: 0 });
  expect(details.backfillSamples).toEqual([7, 8, 9].map(blockId => ({ blockId, en: `Line ${blockId}`, zh: match.zh })));
});

it("immediately skips an already translated block without sampling it", async () => {
  const entries = [{ ...crop }];
  const { details } = await inspectVision(JSON.stringify({ lines: [match] }), entries);
  expect(entries).toEqual([crop]);
  expect(details).toMatchObject({ backfilled: 0, merged: 0, rejectedIou: 1, backfillSamples: [] });
});

it("retries empty lines after 1.5s with the same image and uses both recovered lines", async () => {
  vi.useFakeTimers();
  try {
    const raw = JSON.stringify({ lines: [match, { ...match, box: [400, 500, 30, 10] }] });
    const request = vi.fn().mockResolvedValueOnce('{"lines":[]}').mockResolvedValue(raw);
    const pending = inspectVision(request);
    await vi.advanceTimersByTimeAsync(1499);
    expect(request).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(request).toHaveBeenCalledTimes(2);
    for (const [page, , edge, quality] of request.mock.calls) {
      expect(page).toBe(image);
      expect([edge, quality]).toEqual([1600, 0.85]);
    }
    const { result, details } = await pending;
    expect(result.stats).toMatchObject({ matched: 1, added: 1 });
    expect(details).toMatchObject({ lines: 2, attemptRawLengths: [12, raw.length], parseError: null });
  } finally { vi.useRealTimers(); }
});

it("stops after three empty responses and records each raw length", async () => {
  vi.useFakeTimers();
  try {
    const request = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(" ").mockResolvedValue({ lines: [] });
    const pending = inspectVision(request);
    await vi.advanceTimersByTimeAsync(2999);
    expect(request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    const { result, details } = await pending;
    expect(request).toHaveBeenCalledTimes(3);
    expect(result.blocks).toEqual([]);
    expect(details).toMatchObject({ attempts: 3, attemptRawLengths: [0, 1, 12], parseError: "vision-failed-after-3" });
  } finally { vi.useRealTimers(); }
});

it("uses the third response after two throws spaced 1.5s apart", async () => {
  vi.useFakeTimers();
  try {
    const request = vi.fn().mockRejectedValueOnce(new TypeError("offline"))
      .mockRejectedValueOnce(new DOMException("late", "TimeoutError")).mockResolvedValue({ lines: [match] });
    const pending = inspectVision(request);
    await vi.advanceTimersByTimeAsync(1499);
    expect(request).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1500);
    expect(request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    const { page, details } = await pending;
    expect(request.mock.calls.map(call => call.slice(2, 4))).toEqual([[1600, 0.85], [1600, 0.85], [1000, 0.8]]);
    expect(page.entries).toMatchObject([{ translatedText: match.zh }]);
    expect(details).toMatchObject({ attempts: 3, parseError: null, attemptErrors: [
      { name: "TypeError", message: "offline" }, { name: "TimeoutError", message: "late" }
    ] });
  } finally { vi.useRealTimers(); }
});

it("records three throws in order and stops", async () => {
  vi.useFakeTimers();
  try {
    const request = vi.fn().mockRejectedValueOnce(new TypeError("offline"))
      .mockRejectedValueOnce(new DOMException("late", "TimeoutError")).mockRejectedValue(new DOMException("stop", "AbortError"));
    const pending = inspectVision(request);
    await vi.advanceTimersByTimeAsync(3000);
    const { details } = await pending;
    expect(request).toHaveBeenCalledTimes(3);
    expect(details).toMatchObject({ parseError: "vision-failed-after-3", attemptRawLengths: [0, 0, 0], attemptErrors: [
      { name: "TypeError", message: "offline" }, { name: "TimeoutError", message: "late" }, { name: "AbortError", message: "stop" }
    ] });
  } finally { vi.useRealTimers(); }
});

it("records three empty line arrays as failed attempts", async () => {
  vi.useFakeTimers();
  try {
    const request = vi.fn().mockResolvedValue({ lines: [] });
    const pending = inspectVision(request);
    await vi.advanceTimersByTimeAsync(3000);
    const { details } = await pending;
    expect(request).toHaveBeenCalledTimes(3);
    expect(details.parseError).toBe("vision-failed-after-3");
    expect(details.attemptErrors).toEqual(Array(3).fill({ name: "EmptyLines", message: "No lines returned" }));
  } finally { vi.useRealTimers(); }
});

it("records just one raw length on first success even when all lines match", async () => {
  const raw = JSON.stringify({ lines: [match] });
  const request = vi.fn(async () => raw);
  const { details } = await inspectVision(request);
  expect(request).toHaveBeenCalledOnce();
  expect(details).toMatchObject({ attempts: 1, attemptRawLengths: [raw.length], lines: 1, parseError: null });
});

it("recovers fenced JSON with commentary and reports the first three boxes", async () => {
  const lines = [[10, 10, 45, 50], [200, 200, 5, 10], [500, 500, 50, 50], [500, 500, 50, 50]]
    .map(box => ({ en: "Hello", zh: "你好", box }));
  const raw = "Here:\n```json\n" + JSON.stringify({ lines }) + "\n```\nDone.";
  const { result, details } = await inspectVision(raw);
  expect(result.stats.added).toBe(1);
  expect(details).toMatchObject({ attempted: 1, rawLength: raw.length, lines: 4, rejectedIou: 1, backfilled: 1,
    rejectedArea: 1, added: 1, parseError: null, requestBytes: 0, mime: null, status: null, responseHead: "", finishReason: null,
    sample: [4500, 100, 5000].map((area, i) => ({ en: "Hello", box: lines[i].box, area })) });
});

it("skips large title boxes above the top 22 percent boundary", async () => {
  const { result } = await inspectVision(JSON.stringify({ lines: [
    { en: "Fool Night", zh: "愚者之夜", box: [500, 219, 100, 26] }
  ] }));
  expect(result.blocks).toEqual([]);
  expect(result.entries).toEqual([]);
});

it("skips short all-caps logos and chapter labels even away from the top", async () => {
  const { result } = await inspectVision(JSON.stringify({ lines: [
    { en: "FOOL NIGHT", zh: "愚者之夜", box: [400, 500, 80, 20] },
    { en: "CHAPTER 124", zh: "第124章", box: [400, 600, 80, 20] }
  ] }));
  expect(result.blocks).toEqual([]);
  expect(result.entries).toEqual([]);
});

it("forces a plate for recovered dialogue at the 22 percent boundary", async () => {
  const { result } = await inspectVision(JSON.stringify({ lines: [
    { en: "MY GREAT-GRANDMOTHER SHE HOURAI", zh: "我的曾祖母蓬莱志江", box: [500, 220, 100, 75] }
  ] }));
  expect(result.blocks).toMatchObject([{ source: "vision", forcePlate: true, rect: { x: 500, y: 440, w: 100, h: 150 } }]);
  expect(result.stats.added).toBe(1);
});

it("reports malformed JSON without throwing", async () => {
  const { result, details } = await inspectVision('{"lines": [}');
  expect(result.stats.added).toBe(0);
  expect(details.parseError).toBeTruthy();
  expect(details.parseError.length).toBeLessThanOrEqual(200);
});

it("accepts a 700 square pixel box at original resolution", async () => {
  const request = async () => JSON.stringify({ lines: [{ en: "Hi", zh: "你好", box: [200, 200, 35, 10] }] });
  const result = await runPageVision(image, blocks, settings, { request });
  expect(result.stats.added).toBe(1);
  expect(result.blocks[0].rect).toMatchObject({ w: 35, h: 20 });
});

it("times out after 45 seconds without changing existing render input", async () => {
  vi.useFakeTimers();
  try {
    const before = structuredClone(blocks);
    const pending = runPageVision(image, blocks, settings, { deadline: Date.now() + 45_000, request: () => new Promise(() => {}) });
    await vi.advanceTimersByTimeAsync(45_000);
    expect(await pending).toMatchObject({ stats: { attempted: 1, matched: 0, backfilled: 0, added: 0 }, blocks: [], entries: [] });
    expect(blocks).toEqual(before);
  } finally { vi.useRealTimers(); }
});

it("does not request a page when the switch is off", async () => {
  const request = vi.fn();
  const result = await runPageVision(image, blocks, { ...settings, pageVisionFallback: false }, { request });
  expect(request).not.toHaveBeenCalled();
  expect(result.stats).toEqual({ attempted: 0, matched: 0, backfilled: 0, added: 0 });
});
