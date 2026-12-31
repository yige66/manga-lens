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

  it("keeps a transcribed region retryable when its translation is a placeholder", () => {
    const base = makeRequest().blocks[0];
    const request = { ...makeRequest(), blocks: [0, 1, 2].map((id) => ({ ...base, id })) };
    const result = normalizeProviderPayload({ entries: [
      { id: 0, src: "handwriting", zh: "瀛楄抗鏃犳硶杈ㄨ" },
      { id: 1, src: "bubble", zh: "正常中文" },
      { id: 2, src: "art", zh: "ｕｎｒｅａｄａｂｌｅ" }
    ] }, request);

    expect(result.entries.map((entry) => entry.blockId)).toEqual([1]);
    expect(result.skippedBlocks).toEqual([]);
    expect(result.uncoveredBlocks).toEqual([0, 2]);
    expect(result.warning ?? "").not.toMatch(/no-text/);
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

  it("rebinds one transcribed entry for an unambiguous single-block request", () => {
    const request = { ...makeRequest(), blocks: [{ ...makeRequest().blocks[0], id: 14 }] };
    const result = normalizeProviderPayload({ entries: [{ id: 99, src: "What?", zh: "什么？" }] }, request);

    expect(result.entries[0]).toMatchObject({ blockId: 14, translatedText: "什么？" });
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

  it("never guesses a multi-cell label from a batch index, null, or boolean", () => {
    const request = makeRequest();
    const blocks = [7, 11, 15].map(id => ({ ...request.blocks[0], id }));
    const result = normalizeProviderPayload({ entries: [
      { id: 1, src: "Hi!", zh: "喂！" }, { id: 15, src: "Wait!", zh: "等等！" }
    ], skippedBlocks: [0] }, { ...request, blocks });
    expect(result.entries.map(entry => entry.blockId)).toEqual([15]);
    expect(result.uncoveredBlocks).toEqual([7, 11]);
    expect(result.skippedBlocks).toEqual([]);
    for (const id of [null, true, "", "   ", undefined]) {
      const bad = normalizeProviderPayload({ entries: [{ id, src: "Hi!", zh: "喂！" }] }, request);
      expect(bad.entries).toEqual([]);
      expect(bad.uncoveredBlocks).toEqual([0]);
    }
  });

  it.each(["openai", "bridge"] as const)("leaves incomplete source/translation pairs retryable for %s", provider => {
    const request = makeRequest(provider);
    for (const [src, zh] of [["SQUEAK", "Squeak!"], ["えっ", "えっ"], ["", "你好"], ["???", "你好"],
      ["SQUEAK", "unreadable"], ["AKIRA!", "明！"], ["HOW CAN YOU SAY THAT?", "How can you?"]]) {
      const result = normalizeProviderPayload({ entries: [{ id: 0, src, zh }] }, request);
      expect(result.entries, src).toEqual([]);
      expect(result.uncoveredBlocks).toEqual([0]);
    }
    const unchangedName = normalizeProviderPayload({ entries: [{ id: 0, src: "AI", zh: "AI" }] },
      { ...request, glossary: [{ from: "AI", to: "AI" }] });
    expect(unchangedName.entries[0].translatedText).toBe("AI");
  });

  it("rejects a translated and skipped double claim and preserves transcribed empty cells", () => {
    const request = makeRequest();
    const result = normalizeProviderPayload({ entries: [{ id: 0, src: "Stop!", zh: "" }], skippedBlocks: [0] }, request);
    expect(result.uncoveredBlocks).toEqual([0]);
    expect(result.skippedBlocks).toEqual([]);
    expect(result.skippedSources).toEqual({ 0: "Stop!" });
    expect(() => normalizeProviderPayload({ entries: [{ id: 0, src: "Stop!", zh: "停！" }], skippedBlocks: [0] }, request))
      .toThrow(/block/i);
  });

  it("keeps real dialogue about unreadable text and honors names within a sentence", () => {
    const request = makeRequest();
    const valid = normalizeProviderPayload({ entries: [{ id: 0, src: "I cannot read that sign, Akira!", zh: "晶，我看不清那块牌子！" }] }, request);
    expect(valid.entries[0]?.translatedText).toBe("晶，我看不清那块牌子！");
    const wrong = normalizeProviderPayload({ entries: [{ id: 0, src: "AKIRA, WAIT!", zh: "小明，等等！" }] }, request);
    expect(wrong.uncoveredBlocks).toEqual([0]);
    const unmatched = normalizeProviderPayload({ entries: [{ id: 0, src: "SAKIRA, WAIT!", zh: "小樱，等等！" }] }, request);
    expect(unmatched.uncoveredBlocks).toEqual([]);
  });

  it.each(["openai", "bridge"] as const)("retries swapped %s transcriptions under the original labels only", provider => {
    const request = makeRequest(provider);
    const blocks = ["WAIT!", "RUN!", "WELC0ME!", "YES", "YES"].map((sourceText, i) => ({
      ...request.blocks[0], sourceText, id: 5 + i
    }));
    const result = normalizeProviderPayload({ entries: [
      { id: 5, src: "Run！", zh: "快跑！" }, { id: 6, src: "WAIT!", zh: "等一下！" },
      { id: 7, src: "Welcome!", zh: "欢迎！" }, { id: 8, src: "Yes!", zh: "是的！" },
      { id: 9, src: "Yes", zh: "对。" }
    ] }, { ...request, blocks });
    expect(result.entries.map(entry => [entry.blockId, entry.sourceText])).toEqual([[7, "Welcome!"], [8, "Yes!"], [9, "Yes"]]);
    expect(result.uncoveredBlocks).toEqual([5, 6]);
    expect(result.skippedSources).toEqual({ 5: "WAIT!", 6: "RUN!" });
  });

  it("rejects mixed-script Japanese copied as Chinese even when it contains Han characters", () => {
    const request = makeRequest();
    const result = normalizeProviderPayload({ entries: [{ id: 0, src: "待って！", zh: "待って!" }] }, request);
    expect(result.uncoveredBlocks).toEqual([0]);
    const valid = normalizeProviderPayload({ entries: [{ id: 0, src: "待って！", zh: "等等！" }] }, request);
    expect(valid.entries[0].translatedText).toBe("等等！");
  });

  it("does not reject non-Chinese translations for missing a Chinese glossary target", () => {
    const request = makeRequest();
    for (const [targetLang, zh] of [["ja", "アキラ、待って！"], ["fr", "Akira, attends !"]]) {
      const result = normalizeProviderPayload({ entries: [{ id: 0, src: "Akira, wait!", zh }] }, { ...request, targetLang });
      expect(result.entries[0]?.translatedText).toBe(zh);
    }
    const mismatch = normalizeProviderPayload({ entries: [{ id: 0, src: "Akira, wait!", zh: "John, attends !" }] },
      { ...request, targetLang: "fr", glossary: [{ from: "Akira", to: "Akira" }] });
    expect(mismatch.uncoveredBlocks).toEqual([0]);
  });

  it("checks names joined to East Asian particles and honorifics, without splitting a longer alias", () => {
    const request = { ...makeRequest(), glossary: [
      { from: "アキラ", to: "阿基拉" }, { from: "田中", to: "田中" }, { from: "田中明", to: "小明" }
    ] };
    for (const src of ["アキラさん、待って！", "でもアキラが来たよ", "田中先生の本！"]) {
      const wrong = normalizeProviderPayload({ entries: [{ id: 0, src, zh: "小明，等等！" }] }, request);
      expect(wrong.uncoveredBlocks, src).toEqual([0]);
    }
    const right = normalizeProviderPayload({ entries: [{ id: 0, src: "田中明さん！", zh: "小明先生！" }] }, request);
    expect(right.entries[0].translatedText).toBe("小明先生！");
  });
});
