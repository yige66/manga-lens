import { expect, it } from "vitest";
import { summarizeCoverage } from "../src/providers/coverage.js";
import { mergePageVisionEntries, runPageVision } from "../src/providers/page-vision.js";
import { filterEmptyTranslations, normalizeProviderPayload } from "../src/providers/response.js";
import { DEFAULT_SETTINGS } from "../src/shared/contracts.js";
import { makeRequest } from "./helpers/provider.js";

const request = makeRequest();
const block = (id: number) => ({ ...request.blocks[0], id });
const valid = normalizeProviderPayload({ entries: [{ id: 0, src: "Hey!", zh: "喂！" }] }, request);
const entry = (blockId: number, translatedText = "喂！") => ({ ...valid.entries[0], id: blockId, blockId, translatedText });

it("counts actual rendered blocks once, including the same interjection in distinct bubbles", () => {
  const raw = [0, 1, 2, 3, 4, 5, 6].map(block);
  raw[6].rect = { ...raw[6].rect, w: 5 };
  const result = summarizeCoverage(raw, [0, 1, 2, 3, 7].map(block), [
    entry(0), entry(0), entry(1), { ...entry(2), status: "skipped" }, entry(3, " "), entry(7), entry(99)
  ], [
    { blockId: 1, reason: "no-entry" }, { blockId: 2, reason: "duplicate-fragment" },
    { blockId: 2, reason: "no-entry" }, { blockId: 4, reason: "credit-line" }
  ]);
  expect(result).toEqual({ blocks: 8, translated: 3, skipped: 5, ratio: 3 / 8, skippedReasons: [
    { blockId: 2, reason: "duplicate-fragment" }, { blockId: 3, reason: "empty-translation" },
    { blockId: 4, reason: "credit-line" }, { blockId: 5, reason: "merged" },
    { blockId: 6, reason: "below-minimum-size" }
  ] });
});

it("reports empty pages and failed renders without promoting provider responses", () => {
  expect(summarizeCoverage([], [], [], [])).toMatchObject({ blocks: 0, ratio: 0 });
  expect(summarizeCoverage([block(0)], [block(0)], [], [], "translation-failed"))
    .toMatchObject({ translated: 0, skippedReasons: [{ blockId: 0, reason: "translation-failed" }] });
});

it("leaves copied English sentences and stray Latin fragments available for coverage retries", () => {
  for (const zh of ["wait for me!", "W"]) {
    const result = normalizeProviderPayload({ entries: [{ id: 0, src: "WAIT FOR ME", zh }] }, request);
    expect(result.entries).toEqual([]);
    expect(result.uncoveredBlocks).toEqual([0]);
  }
  const cached = filterEmptyTranslations({ ...valid, cached: true,
    entries: [entry(0, " "), entry(1, "啊"), { ...entry(2), status: "failed" }] });
  expect(cached.result.entries.map(e => e.blockId)).toEqual([1]);
  expect(cached.result.uncoveredBlocks).toEqual([0, 2]);
});

it("prevents a vision fill from overwriting an unrelated crop in the render map", () => {
  const crop = { ...entry(8), id: 0 };
  const page = { entries: [crop] };
  const vision = [entry(0, "你好")];
  mergePageVisionEntries(page, vision);
  expect(new Set(page.entries.map(item => item.id)).size).toBe(2);
  expect(page.entries.map(item => item.blockId)).toEqual([8, 0]);
  expect(vision[0].id).toBe(0);
});

it("recovers punctuated all-caps dialogue near page edges while rejecting empty vision fills", async () => {
  const result = await runPageVision({ width: 1000, height: 2000 } as ImageData, [],
    { ...DEFAULT_SETTINGS, provider: "openai" }, { request: async () => ({ lines: [
      { en: "ARE YOU OK?", zh: "没事吧？", box: [50, 100, 100, 50] },
      { en: "WAIT!", zh: "等等！", box: [50, 500, 60, 20] },
      { en: "Help me!", zh: "…", box: [50, 700, 60, 20] }
    ] }) });
  expect(result.entries.map(item => item.translatedText)).toEqual(["没事吧？", "等等！"]);
});

it("recovers sentences ending in an ASCII period without accepting chapter labels", async () => {
  const result = await runPageVision({ width: 1000, height: 2000 } as ImageData, [],
    { ...DEFAULT_SETTINGS, provider: "openai" }, { request: async () => ({ lines: [
      { en: "I AM FINE.", zh: "我没事。", box: [50, 100, 100, 50] },
      { en: "CHAPTER 124.", zh: "第124章", box: [400, 600, 80, 20] },
      { en: "FOOL NIGHT", zh: "愚者之夜", box: [400, 500, 80, 20] }
    ] }) });
  expect(result.entries.map(item => item.translatedText)).toEqual(["我没事。"]);
});
