import { describe, expect, it, vi } from "vitest";
import { describeMessageRejection, validateConfig, validateMessage, validateProviderRequest, validateTextBlock } from "../src/shared/validation.js";
import { DEFAULT_OPENAI_MODEL, normalizeOpenAIModel } from "../src/shared/contracts.js";
import type { ProviderRequest, TextBlock } from "../src/shared/contracts.js";

const block: TextBlock = { id: 0, rect: { x: 10, y: 10, w: 60, h: 40 }, normalizedBox: [100, 100, 600, 400], orientation: "unknown", sourceText: "", sourceLines: [], strokeMask: { bounds: { x: 10, y: 10, w: 60, h: 40 }, encoding: "none", threshold: 130, dilationPx: 0 }, foreground: "#000000", background: "#ffffff", confidence: 0.8, inverted: false, lineCount: 1, manual: false };
const request: ProviderRequest = { version: "1", requestId: "r1", pageId: "p1", provider: "bridge", sourceLang: "auto", targetLang: "zh-CN", image: { dataUrl: "data:image/png;base64,AA==", width: 100, height: 100 }, blocks: [block], styleHints: { preserveLineCount: true, allowedOrientations: ["h", "v"], maxFontSize: 26, minFontSize: 6 }, attempt: 0 };

describe("validation", () => {
  const page = { type: "ML_PAGE_VISION", version: "1", requestId: "page" };
  const payload = { kind: "page-vision", prompt: "```\nRead all text: {anything}\n```", image_url: { url: "data:image/jpeg;base64,/9j/4A==" } };

  it("accepts free-form page prompts with exactly one inline image", () => {
    expect(validateMessage({ ...page, payload })).toBe(true);
    expect(validateMessage({ ...page, payload: { dataUrl: payload.image_url.url } })).toBe(true);
    expect(validateMessage({ ...page, payload: { ...payload, image_url: [payload.image_url, payload.image_url] } })).toBe(false);
    expect(validateMessage({ ...page, payload: { ...payload, image_url: { url: "https://example.test/page.jpg" } } })).toBe(false);
    expect(validateMessage({ ...page, payload: { ...payload, prompt: 123 } })).toBe(false);
  });

  it("identifies a missing page prompt", () => {
    const message = { ...page, payload: { kind: payload.kind, image_url: payload.image_url } };
    expect(describeMessageRejection(message)).toBe("page-vision:prompt");
  });

  it("identifies a non-data page image URL", () => {
    const message = { ...page, payload: { ...payload, image_url: { url: "https://example.test/page.jpg" } } };
    expect(describeMessageRejection(message)).toBe("page-vision:image-url");
  });

  it("names an unsupported message type within the diagnostic limit", () => {
    expect(describeMessageRejection({ ...page, type: "ML_UNKNOWN" })).toBe("unsupported-type:ML_UNKNOWN");
    expect(describeMessageRejection({ ...page, type: "ML_" + "X".repeat(150) })).toHaveLength(120);
  });

  it("returns IMAGE_TOO_LARGE only above the 4 MiB page data URL limit", async () => {
    const url = "data:image/webp;base64,".padEnd(4 * 1024 * 1024, "A");
    const message = { ...page, payload: { ...payload, image_url: { url } } };
    const oversized = { ...page, payload: { ...payload, image_url: { url: url + "A" } } };
    const addListener = vi.fn();
    vi.stubGlobal("chrome", { runtime: { onMessage: { addListener } } });
    try {
      await import("../src/background/index.js");
      const respond = vi.fn();
      addListener.mock.calls[0][0]({ ...page, payload: { ...payload, prompt: undefined } }, {}, respond);
      expect(respond).toHaveBeenCalledWith(expect.objectContaining({ error: expect.objectContaining({ code: "INVALID_MESSAGE", message: "Invalid Manga Lens message: page-vision:prompt" }) }));
      addListener.mock.calls[0][0](oversized, {}, respond);
      expect(describeMessageRejection(oversized)).toBe("oversized");
      expect(respond).toHaveBeenCalledWith(expect.objectContaining({ ok: false, requestId: "page", error: expect.objectContaining({ code: "IMAGE_TOO_LARGE" }) }));
      expect(validateMessage(message)).toBe(true);
      expect(validateMessage(oversized)).toBe(false);
      expect(validateMessage({ ...page, payload: { dataUrl: url + "A" } })).toBe(false);
    } finally { vi.unstubAllGlobals(); }
  });

  it("keeps ordinary translations subject to provider request validation", () => {
    const translation = { ...page, type: "ML_TRANSLATE_IMAGE" };
    expect(validateMessage({ ...translation, payload: request })).toBe(true);
    expect(validateMessage({ ...translation, payload: { ...request, attempt: 3 } })).toBe(false);
    expect(validateMessage({ ...translation, payload })).toBe(false);
  });

  it("rejects malformed glossary data without throwing and accepts the dialog limit", () => {
    for (const glossary of [[null], "x=y", [{ from: "x", to: "y".repeat(257) }]]) {
      expect(validateProviderRequest({ ...request, glossary })).toBe(false);
    }
    const glossary = Array.from({ length: 256 }, (_, i) => ({ from: String(i), to: "值" }));
    expect(validateProviderRequest({ ...request, glossary })).toBe(true);
    expect(validateProviderRequest({ ...request, glossary: [...glossary, { from: "last", to: "末" }] })).toBe(false);
  });

  it("normalizes missing stored OpenAI models to the shared default", () => {
    expect(DEFAULT_OPENAI_MODEL).toBe("gpt-6.2-sol");
    expect(normalizeOpenAIModel(undefined)).toBe(DEFAULT_OPENAI_MODEL);
    expect(normalizeOpenAIModel("  ")).toBe(DEFAULT_OPENAI_MODEL);
    expect(normalizeOpenAIModel("custom-model")).toBe("custom-model");
  });

  it("accepts a valid message and block", () => {
    expect(validateTextBlock(block, { width: 100, height: 100 })).toBe(true);
    expect(validateProviderRequest(request)).toBe(true);
    expect(validateMessage({ type: "ML_LOAD_IMAGE", version: "1", requestId: "r1", payload: { url: "https://example.test/a.png" } })).toBe(true);
    expect(validateMessage({ type: "ML_DETECT_IMAGE", version: "1", requestId: "r2", payload: { width: 2, height: 2, data: new Uint8ClampedArray(16).buffer, options: { timeoutMs: 1000 } } })).toBe(true);
    expect(validateMessage({ type: "ML_CANCEL_TRANSLATE_IMAGE", version: "1", requestId: "r3" })).toBe(true);
  });

  it("rejects unsupported versions, unsafe URLs and out-of-bounds blocks", () => {
    expect(validateMessage({ type: "ML_GET_STATE", version: "2", requestId: "r1" })).toBe(false);
    expect(validateMessage({ type: "ML_LOAD_IMAGE", version: "1", requestId: "r1", payload: { url: "file:///secret.png" } })).toBe(false);
    expect(validateMessage({ type: "ML_DETECT_IMAGE", version: "1", requestId: "r2", payload: { width: 2, height: 2, data: new Uint8ClampedArray(4).buffer, options: { timeoutMs: -1 } } })).toBe(false);
    expect(validateTextBlock({ ...block, rect: { x: 90, y: 10, w: 20, h: 40 } }, { width: 100, height: 100 })).toBe(false);
  });

  it("keeps provider limits separate from provider kind", () => {
    expect(validateConfig({ kind: "bridge", id: "bridge", command: "codex", batchSize: 8, concurrency: 2, maxTextLength: 12000, timeoutMs: 1000, enabled: true })).toBe(true);
    expect(validateConfig({ kind: "openai", id: "openai", endpoint: "https://api.example.test/v1", model: "vision", batchSize: 1, concurrency: 1, maxTextLength: 12000, timeoutMs: 1000, enabled: true })).toBe(true);
    expect(validateConfig({ kind: "openai", id: "openai", endpoint: "https://api.example.test/v1", model: "vision", batchSize: 1, batchConcurrency: 2, maxTextLength: 12000, timeoutMs: 1000, enabled: true })).toBe(true);
    expect(validateConfig({ kind: "openai", id: "openai", endpoint: "not-a-url", model: "vision", batchSize: 1, concurrency: 1, maxTextLength: 12000, timeoutMs: 1000, enabled: true })).toBe(false);
  });

  it("accepts an optional translation budget setting", () => {
    expect(validateConfig({ kind: "openai", id: "openai", endpoint: "https://api.example.test/v1", model: "vision", batchSize: 1, concurrency: 1, maxTextLength: 12000, timeoutMs: 1000, translateBudgetMs: 120_000, enabled: true })).toBe(true);
    expect(validateConfig({ kind: "openai", id: "openai", endpoint: "https://api.example.test/v1", model: "vision", batchSize: 1, concurrency: 1, maxTextLength: 12000, timeoutMs: 1000, translateBudgetMs: 59_999, enabled: true })).toBe(false);
    expect(validateConfig({ kind: "openai", id: "openai", endpoint: "https://api.example.test/v1", model: "vision", batchSize: 1, concurrency: 1, maxTextLength: 12000, timeoutMs: 1000, translateBudgetMs: 600_001, enabled: true })).toBe(false);
  });
});
