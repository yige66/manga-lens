import { describe, expect, it } from "vitest";
import { isPlaceholderTranslation, isPunctuationOnlyTranslation, normalizeProviderPayload } from "../src/providers/response.js";
import { validateProviderRequest, validateProviderResult } from "../src/shared/validation.js";
import { makeRequest } from "./helpers/provider.js";

describe("provider wire contract", () => {
  it("recognizes the mojibake placeholder explanation", () => {
    expect(isPlaceholderTranslation("\uFF08\u65E0\u6CD5\u62FC\u6E05\u7684\u6587\u5B57\uFF09")).toBe(true);
  });

  it("treats punctuation-only mojibake as empty and leaves the block uncovered", () => {
    const punctuationOnly = String.fromCodePoint(0x9225, 0xFE39, 0x20AC, 0x3F);
    const result = normalizeProviderPayload({ entries: [{ id: 0, src: "ellipsis", zh: punctuationOnly }] }, makeRequest());
    expect(isPunctuationOnlyTranslation(punctuationOnly)).toBe(true);
    expect(result.entries).toEqual([]);
    expect(result.uncoveredBlocks).toEqual([0]);
    expect(result.skippedBlocks).toEqual([]);
  });

  it("does not classify a punctuation-prefixed sentence as punctuation-only", () => {
    const sentence = String.fromCodePoint(0x9225, 0xFE39, 0x20AC, 0xFE41, 0x20AC, 0x5C7C, 0x7B16, 0x6FC2, 0x901B, 0x7BC3, 0x6D63, 0x5FD3, 0x6E6A, 0x95AD, 0xFF49, 0x5677, 0x9286, 0x3F);
    expect(isPunctuationOnlyTranslation(sentence)).toBe(false);
  });

  it("accepts a valid request and normalized single-page result", () => {
    const request = makeRequest();
    expect(validateProviderRequest(request)).toBe(true);
    const result = normalizeProviderPayload({ entries: [{ id: 0, src: "Hello", zh: "你好" }] }, request);
    expect(validateProviderResult(result, request)).toBe(true);
    expect(result.entries[0]).toMatchObject({ id: 0, blockId: 0, sourceText: "Hello", translatedText: "你好" });
    expect(result.skippedBlocks).toEqual([]);
    expect(result.uncoveredBlocks).toEqual([]);
  });

  it("drops illegible placeholder translations and marks their blocks no-text", () => {
    const base = makeRequest().blocks[0];
    const request = { ...makeRequest(), blocks: [0, 1, 2].map((id) => ({ ...base, id })) };
    const result = normalizeProviderPayload({ entries: [
      { id: 0, src: "handwriting", zh: "瀛楄抗鏃犳硶杈ㄨ" },
      { id: 1, src: "bubble", zh: "正常中文" },
      { id: 2, src: "art", zh: "ｕｎｒｅａｄａｂｌｅ" }
    ] }, request);

    expect(result.entries.map((entry) => entry.blockId)).toEqual([1]);
    expect(result.skippedBlocks).toEqual([0, 2]);
    expect(result.uncoveredBlocks).toEqual([]);
    expect(result.warning).toContain("no-text:0,2");
    expect(validateProviderResult(result, request)).toBe(true);
  });

  it("rejects a missing block, an out-of-bounds block, and overlong text", () => {
    const request = makeRequest();
    expect(validateProviderRequest({ ...request, blocks: [] })).toBe(true);
    expect(validateProviderRequest({ ...request, blocks: [{ ...request.blocks[0], rect: { x: 20, y: 4, w: 20, h: 16 } }] })).toBe(false);
    expect(validateProviderRequest({ ...request, blocks: [{ ...request.blocks[0], sourceText: "x".repeat(48_001) }] })).toBe(false);
  });

  it("requires explicit uncoveredBlocks and reports omitted translations", () => {
    const request = makeRequest();
    const partial = normalizeProviderPayload({ entries: [] }, request);
    expect(partial.uncoveredBlocks).toEqual([0]);
    expect(validateProviderResult({ ...partial, uncoveredBlocks: undefined }, request)).toBe(false);
  });

  it("rejects malformed provider output and warns on unknown entry ids", () => {
    const request = { ...makeRequest(), blocks: [0, 1, 2].map((id) => ({ ...makeRequest().blocks[0], id })) };
    expect(() => normalizeProviderPayload("not-json", request)).toThrow(/JSON/i);
    const result = normalizeProviderPayload({ entries: [{ id: 99, src: "?", zh: "?" }, { id: 0, src: "Hello", zh: "浣犲ソ" }, { id: 1, src: "World", zh: "涓栫晫" }, { id: 2, src: "Again", zh: "鍐嶈" }] }, request);
    expect(result.entries.map((entry) => entry.blockId)).toEqual([0, 1, 2]);
    expect(result.warning).toMatch(/invalid-provider-id:99/);
  });

  it("rebinds one unknown entry for a single-block request", () => {
    const request = { ...makeRequest(), blocks: [{ ...makeRequest().blocks[0], id: 14 }] };
    const result = normalizeProviderPayload({ entries: [{ id: 99, src: "?", zh: "rebound" }] }, request);

    expect(result.entries[0]).toMatchObject({ blockId: 14, translatedText: "rebound" });
    expect(result.usage?.rebound).toBe(true);
    expect(result.uncoveredBlocks).toEqual([]);
    expect(validateProviderResult(result, request)).toBe(true);
  });

  it("drops ambiguous entries during single-block rebound", () => {
    const request = { ...makeRequest(), blocks: [{ ...makeRequest().blocks[0], id: 14 }] };
    const result = normalizeProviderPayload({ entries: [{ id: 0, src: "a", zh: "甲" }, { id: 1, src: "b", zh: "乙" }] }, request);

    expect(result.entries).toEqual([]);
    expect(result.usage?.rebindWarning).toBe("ambiguous-rebind");
    expect(result.warning).toContain("ambiguous-rebind");
    expect(result.uncoveredBlocks).toEqual([14]);
  });

  it("keeps multi-block id filtering unchanged", () => {
    const base = makeRequest().blocks[0];
    const request = { ...makeRequest(), blocks: [0, 1].map((id) => ({ ...base, id })) };
    const result = normalizeProviderPayload({ entries: [{ id: 0, src: "a", zh: "甲" }, { id: 99, src: "x", zh: "未知" }] }, request);

    expect(result.entries.map((entry) => entry.blockId)).toEqual([0]);
    expect(result.warning).toContain("invalid-provider-id:99");
    expect(result.usage?.rebound).toBeUndefined();
  });

  it("filters unknown skipped ids while retaining valid skipped ids", () => {
    const request = { ...makeRequest(), blocks: [0, 1].map((id) => ({ ...makeRequest().blocks[0], id })) };
    const result = normalizeProviderPayload({ entries: [], skippedBlocks: [1, 99] }, request);

    expect(result.skippedBlocks).toEqual([1]);
    expect(result.uncoveredBlocks).toEqual([0]);
    expect(result.warning).toMatch(/invalid-provider-id:99/);
    expect(validateProviderResult(result, request)).toBe(true);
  });

  it("filters unknown entry and skipped ids in the same provider response", () => {
    const request = { ...makeRequest(), blocks: [0, 1].map((id) => ({ ...makeRequest().blocks[0], id })) };
    const result = normalizeProviderPayload({ entries: [{ id: 0, src: "Hello", zh: "浣犲ソ" }, { id: 99, src: "?", zh: "?" }], skippedBlocks: [1, 98] }, request);

    expect(result.entries.map((entry) => entry.blockId)).toEqual([0]);
    expect(result.skippedBlocks).toEqual([1]);
    expect(result.warning).toMatch(/invalid-provider-id:99/);
    expect(result.warning).toMatch(/invalid-provider-id:98/);
    expect(validateProviderResult(result, request)).toBe(true);
  });

  it("accepts a response whose skipped ids are all unknown", () => {
    const request = makeRequest();
    const result = normalizeProviderPayload({ entries: [], skippedBlocks: [99] }, request);

    expect(result.entries).toEqual([]);
    expect(result.skippedBlocks).toEqual([]);
    expect(result.uncoveredBlocks).toEqual([0]);
    expect(result.warning).toBe("invalid-provider-id:99");
    expect(validateProviderResult(result, request)).toBe(true);
  });

  it("maps legacy positional ids back to original batch ids", () => {
    const request = makeRequest();
    const batchRequest = { ...request, blocks: request.blocks.map((block) => ({ ...block, id: 16 })) };
    const result = normalizeProviderPayload({ entries: [{ id: 0, src: "Hello", zh: "浣犲ソ" }] }, batchRequest);

    expect(result.entries[0].blockId).toBe(16);
    expect(result.uncoveredBlocks).toEqual([]);
  });
});
