import { describe, expect, it } from "vitest";
import { mergeTranslationEntries } from "../src/render/dedupe.js";
import type { TranslationEntry } from "../src/shared/contracts.js";

function entry(blockId: number, translatedText: string): TranslationEntry {
  return {
    id: blockId,
    blockId,
    sourceText: `source-${blockId}`,
    translatedText,
    textRect: { x: 0, y: 0, w: 1, h: 1 },
    style: { orientation: "h", color: "#111111", fill: "#ffffff", outline: 0, weight: 400, fontFamily: "sans", fontSize: 16, lineHeight: 1.18, align: "center", lineCount: 1, inferred: false },
    confidence: 1,
    overflow: false,
    status: "translated"
  };
}

describe("render translation entry history", () => {
  it("merges entries across batches", () => {
    expect(mergeTranslationEntries([entry(13, "first")], [entry(2, "second"), entry(8, "third")]).map((item) => item.blockId)).toEqual([13, 2, 8]);
  });

  it("keeps the longer translation when a block appears in both batches", () => {
    expect(mergeTranslationEntries([entry(8, "short")], [entry(8, "the fuller translation")]).map((item) => item.translatedText)).toEqual(["the fuller translation"]);
    expect(mergeTranslationEntries([entry(8, "the fuller translation")], [entry(8, "short")]).map((item) => item.translatedText)).toEqual(["the fuller translation"]);
  });

  it("keeps state.entries complete across render passes", () => {
    const state = { entries: [] as TranslationEntry[] };
    state.entries = mergeTranslationEntries(state.entries, [entry(13, "first")]);
    state.entries = mergeTranslationEntries(state.entries, [entry(2, "second"), entry(8, "third")]);

    expect(state.entries.map((item) => item.blockId)).toEqual([13, 2, 8]);
  });
});
