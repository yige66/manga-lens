import { describe, expect, it } from "vitest";
import { appendOrphanGroups, ensureTextRectInBlock, groupTextBlocks, groupTranslationEntries, mergeSameRowBlocks, mergeTextBlocks, mergeVerticalBlocks, trimContainedTranslationEntries } from "../src/render/groups.js";
import type { TextBlock, TranslationEntry } from "../src/shared/contracts.js";

function block(id: number, rect: { x: number; y: number; w: number; h: number }): TextBlock {
  return {
    id, rect, normalizedBox: [0, 0, 1000, 1000], orientation: "h", sourceText: `source-${id}`, sourceLines: [`source-${id}`],
    strokeMask: { bounds: rect, encoding: "none", threshold: 130, dilationPx: 0 }, foreground: "#202020", background: "#f0f0f0",
    confidence: 1, inverted: false, lineCount: 1, manual: false
  };
}

function entry(blockId: number, translatedText: string): TranslationEntry {
  return {
    id: blockId, blockId, sourceText: `source-${blockId}`, translatedText, textRect: { x: 0, y: 0, w: 1, h: 1 },
    style: { orientation: "h", color: "#111111", fill: "#ffffff", outline: 0, weight: 400, fontFamily: "sans", fontSize: 16, lineHeight: 1.18, align: "center", lineCount: 1, inferred: false },
    confidence: 1, overflow: false, status: "translated"
  };
}

describe("render block groups", () => {
  it("recovers block 12 even when another group includes it only for erasure", () => {
    const parent = block(1, { x: 10, y: 10, w: 160, h: 90 });
    const extra = block(12, { x: 20, y: 20, w: 40, h: 20 });
    const fragment = block(13, { x: 55, y: 20, w: 10, h: 10 });
    const blocks = [parent, extra, fragment];
    const retained = entry(1, "a much longer sentence");
    const missing = entry(12, "short");
    const groups = groupTranslationEntries(blocks, [retained], [12, 13]);
    expect(groups[0].blocks).toContain(extra);
    expect(groups[0].entries).toEqual([retained]);

    appendOrphanGroups(groups, blocks, [retained, missing], new Set([13]));
    expect(groups).toHaveLength(2);
    expect(groups[1]).toMatchObject({ orphan: true, blocks: [extra], entries: [missing], eraseBlocks: [extra, fragment] });
  });

  it("does not add a fallback for a block already represented by another entry", () => {
    const blocks = [block(12, { x: 20, y: 20, w: 40, h: 20 })];
    const retained = entry(12, "a much longer sentence");
    const groups = groupTranslationEntries(blocks, [retained, { ...entry(12, "short"), id: 99 }]);
    expect(groups).toHaveLength(1);
    expect(groups[0].entries).toEqual([retained]);
    expect(groups[0].orphan).toBeFalsy();
  });

  it("counts only the two fallback groups in orphanGroups", () => {
    const blocks = [
      block(1, { x: 10, y: 10, w: 160, h: 90 }),
      block(12, { x: 20, y: 20, w: 40, h: 20 }),
      block(14, { x: 90, y: 60, w: 40, h: 20 })
    ];
    const groups = groupTranslationEntries(blocks, [entry(1, "a much longer sentence"), entry(12, "first"), entry(14, "second")]);
    const fallbacks = groups.filter((group) => group.orphan);
    expect(fallbacks.map((group) => group.entries[0].blockId)).toEqual([12, 14]);
    expect(fallbacks).toHaveLength(groups.length - 1);
  });

  it("merges intersecting high-overlap blocks and expands the union layout rect by 2px", () => {
    const groups = groupTextBlocks([block(0, { x: 10, y: 10, w: 40, h: 20 }), block(1, { x: 18, y: 12, w: 30, h: 16 }), block(2, { x: 100, y: 10, w: 20, h: 20 })]);
    expect(groups).toHaveLength(2);
    expect(groups[0].blocks.map((item) => item.id)).toEqual([0, 1]);
    expect(groups[0].rect).toEqual({ x: 10, y: 10, w: 40, h: 20 });
    expect(groups[0].layoutRect).toEqual({ x: 8, y: 8, w: 44, h: 24 });
  });

  it("does not merge separate bubbles even when their edges are close", () => {
    const groups = groupTextBlocks([block(0, { x: 0, y: 0, w: 20, h: 20 }), block(1, { x: 19, y: 18, w: 20, h: 20 })]);
    expect(groups).toHaveLength(2);
  });

  it("sorts group entries by block position and joins their translations", () => {
    const blocks = [block(1, { x: 20, y: 18, w: 20, h: 16 }), block(0, { x: 20, y: 10, w: 20, h: 16 })];
    const groups = groupTranslationEntries(blocks, [entry(1, "second"), entry(0, "first")]);
    expect(groups).toHaveLength(1);
    expect(groups[0].entries.map((item) => item.blockId)).toEqual([0, 1]);
    expect(groups[0].text).toBe("first\nsecond");
  });

  it("recovers a dropped entry with its own layout and nearby erase coverage", () => {
    const parent = block(0, { x: 10, y: 10, w: 160, h: 90 });
    const child = block(1, { x: 20, y: 20, w: 40, h: 20 });
    const other = block(2, { x: 300, y: 20, w: 50, h: 20 });
    const fragment = block(3, { x: 55, y: 20, w: 10, h: 10 });
    const dropped = entry(1, "short");
    const groups = groupTranslationEntries([parent, child, other, fragment], [entry(0, "a much longer sentence"), dropped, entry(2, "other")], [3]);

    expect(groups).toHaveLength(3);
    const fallback = groups.find((group) => group.entries.includes(dropped));
    expect(fallback).toMatchObject({ orphan: true, blocks: [child], entries: [dropped], rect: child.rect, layoutRect: { x: 18, y: 18, w: 44, h: 24 } });
    expect(fallback?.eraseBlocks).toContain(fragment);
  });

  it("keeps grouped blocks unique and recovers only the fullest entry for a missing block", () => {
    const parent = block(0, { x: 10, y: 10, w: 160, h: 90 });
    const child = block(1, { x: 20, y: 20, w: 40, h: 20 });
    const retained = entry(0, "a much longer sentence");
    const full = { ...entry(1, "complete"), id: 2 };
    const groups = groupTranslationEntries([parent, child], [retained, entry(1, "part..."), full], [1]);

    expect(groups.flatMap((group) => group.blocks)).toEqual([parent, child]);
    expect(groups.flatMap((group) => group.entries)).toEqual([retained, full]);
    expect(groups.filter((group) => group.orphan)).toHaveLength(1);
  });

  it("does not promote a block without a translation entry", () => {
    const translated = block(0, { x: 10, y: 10, w: 40, h: 20 });
    const missing = block(1, { x: 100, y: 10, w: 40, h: 20 });
    const groups = groupTranslationEntries([translated, missing], [entry(0, "only")]);

    expect(groups.flatMap((group) => group.blocks)).toEqual([translated]);
    expect(groups.filter((group) => group.orphan)).toHaveLength(0);
  });

  it("trims a shorter contained translation when the longer one is complete", () => {
    const parent = block(12, { x: 20, y: 20, w: 236, h: 114 });
    const child = block(13, { x: 44, y: 24, w: 88, h: 33 });
    const result = trimContainedTranslationEntries([parent, child], [entry(12, "完整句子内容足够长"), entry(13, "第一行…")]);

    expect(result.map((item) => item.blockId)).toEqual([12]);
  });

  it("keeps contained translations when their effective lengths are close", () => {
    const parent = block(12, { x: 20, y: 20, w: 236, h: 114 });
    const child = block(13, { x: 44, y: 24, w: 88, h: 33 });
    const result = trimContainedTranslationEntries([parent, child], [entry(12, "完整句子"), entry(13, "短句内容")]);

    expect(result.map((item) => item.blockId)).toEqual([12, 13]);
  });

  it("leaves non-overlapping translations untouched", () => {
    const first = block(12, { x: 20, y: 20, w: 100, h: 50 });
    const second = block(13, { x: 200, y: 20, w: 40, h: 20 });
    const result = trimContainedTranslationEntries([first, second], [entry(12, "完整句子内容足够长"), entry(13, "短…")]);

    expect(result.map((item) => item.blockId)).toEqual([12, 13]);
  });

  it("includes an untranslated detector candidate within a 10px gap in erase coverage", () => {
    const translated = block(0, { x: 20, y: 20, w: 30, h: 20 });
    const filteredCandidate = block(1, { x: 55, y: 20, w: 18, h: 20 });
    const groups = groupTranslationEntries([translated, filteredCandidate], [entry(0, "译文")]);

    expect(groups[0].blocks.map((item) => item.id)).toEqual([0]);
    expect(groups[0].eraseBlocks.map((item) => item.id)).toEqual([0, 1]);
    expect(groups[0].rect).toEqual({ x: 20, y: 20, w: 30, h: 20 });
  });

  it("anchors layout to contained text blocks while keeping the union for erase coverage", () => {
    const container = block(9, { x: 549, y: 820, w: 112, h: 227 });
    container.sourceText = "";
    const leftText = block(11, { x: 532, y: 856, w: 44, h: 14 });
    leftText.sourceText = "";
    const rightText = block(10, { x: 599, y: 852, w: 27, h: 15 });
    rightText.sourceText = "";

    const groups = groupTranslationEntries([container, rightText, leftText], [entry(9, "正面。")]);

    expect(groups).toHaveLength(1);
    expect(groups[0].rect).toEqual(container.rect);
    expect(groups[0].anchorRect).toEqual({ x: 532, y: 852, w: 94, h: 18 });
    expect(groups[0].anchorRect.y + groups[0].anchorRect.h / 2).toBeCloseTo(861, 5);
  });

  it("keeps the layout anchor separate from an expanded erase rectangle", () => {
    const banner = block(0, { x: 63, y: 35, w: 345, h: 23 });
    banner.layoutRect = { ...banner.rect };
    banner.anchorRect = { ...banner.rect };
    banner.eraseRect = { x: 0, y: 35, w: 900, h: 23 };
    const groups = groupTranslationEntries([banner], [entry(0, "译文")]);

    expect(groups[0].anchorRect).toEqual(banner.anchorRect);
    expect(groups[0].layoutRect).toEqual({ x: 61, y: 33, w: 349, h: 27 });
    expect(groups[0].eraseRect).toEqual({ x: -2, y: 33, w: 904, h: 27 });
  });

  it("does not let an erase-only overlapping block move the text anchor", () => {
    const banner = block(0, { x: 63, y: 35, w: 345, h: 23 });
    const overlappingEraseOnly = block(1, { x: 274, y: 35, w: 328, h: 476 });
    const groups = groupTranslationEntries([banner, overlappingEraseOnly], [entry(0, "译文")], [1]);

    expect(groups[0].blocks.map((item) => item.id)).toEqual([0, 1]);
    expect(groups[0].anchorRect).toEqual(banner.rect);
  });

  it("keeps separate entry layout rects when detector geometry puts distant blocks in one erase group", () => {
    const upper = block(0, { x: 10, y: 10, w: 30, h: 18 });
    const lower = block(1, { x: 220, y: 220, w: 30, h: 18 });
    upper.layoutRect = { x: 0, y: 0, w: 260, h: 260 };
    lower.layoutRect = { x: 0, y: 0, w: 260, h: 260 };
    const groups = groupTranslationEntries([upper, lower], [entry(0, "上"), entry(1, "下")]);

    expect(groups).toHaveLength(1);
    expect(groups[0].sharedLayout).toBe(false);
    expect(groups[0].entries.map((item) => item.blockId)).toEqual([0, 1]);
  });

  it("shares one layout for multiple lines belonging to the same block", () => {
    const same = block(0, { x: 10, y: 10, w: 80, h: 36 });
    const first = entry(0, "第一行");
    const second = { ...entry(0, "第二行"), id: 1 };
    const groups = groupTranslationEntries([same], [first, second]);

    expect(groups).toHaveLength(1);
    expect(groups[0].entries).toHaveLength(2);
    expect(groups[0].sharedLayout).toBe(true);
  });

  it("resets a non-intersecting text rect inside its block and reports anchor mismatch", () => {
    const result = ensureTextRectInBlock({ x: 200, y: 200, w: 20, h: 12 }, { x: 10, y: 15, w: 40, h: 24 });

    expect(result.warning).toBe("anchor-mismatch");
    expect(result.textRect).toEqual({ x: 10, y: 15, w: 20, h: 12 });
  });

  it("merges blocks that sit on the same text line", () => {
    const left = block(0, { x: 0, y: 10, w: 20, h: 12 });
    const right = block(1, { x: 26, y: 11, w: 18, h: 12 });
    const merged = mergeSameRowBlocks([left, right]);
    expect(merged).toHaveLength(1);
    expect(merged[0].rect.w).toBe(44);
  });

  it("adapts the same-row gap to glyph height", () => {
    const left = block(0, { x: 0, y: 10, w: 20, h: 24 });
    const right = block(1, { x: 38, y: 10, w: 18, h: 24 });
    const merged = mergeSameRowBlocks([left, right]);

    expect(merged).toHaveLength(1);
    expect(merged[0].rect.w).toBe(56);
  });

  it("merges fragmented same-row text at the wider threshold and keeps source reading order", () => {
    const fragments = [
      { ...block(2, { x: 54, y: 10, w: 8, h: 20 }), sourceText: "beta" },
      { ...block(0, { x: 0, y: 11, w: 12, h: 20 }), sourceText: "alpha" },
      { ...block(1, { x: 22, y: 10, w: 12, h: 20 }), sourceText: "middle" },
      { ...block(3, { x: 82, y: 10, w: 8, h: 20 }), sourceText: "tail" }
    ];
    const merged = mergeSameRowBlocks(fragments, undefined, 120);

    expect(merged).toHaveLength(1);
    expect(merged[0].sourceText).toBe("alpha middle beta tail");
    expect(merged[0].rect.w).toBe(90);
  });

  it("merges vertically wrapped paragraph blocks and keeps the smallest id", () => {
    const upper = block(7, { x: 100, y: 10, w: 100, h: 20 });
    const lower = block(2, { x: 105, y: 32, w: 90, h: 18 });
    const merged = mergeVerticalBlocks([upper, lower]);

    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ id: 2, rect: { x: 100, y: 10, w: 100, h: 40 }, lineCount: 2 });
  });

  it("merges three tightly stacked lines in top-to-bottom source order", () => {
    const merged = mergeVerticalBlocks([
      { ...block(2, { x: 100, y: 48, w: 100, h: 20 }), sourceText: "third" },
      { ...block(0, { x: 100, y: 0, w: 100, h: 20 }), sourceText: "first" },
      { ...block(1, { x: 130, y: 24, w: 100, h: 20 }), sourceText: "second" }
    ], 100);

    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ lineCount: 3, sourceText: "first second third" });
  });

  it("keeps stacked lines separate across a thin balloon outline", () => {
    const outline = { ...block(1, { x: 100, y: 24, w: 100, h: 2 }), sourceText: "" };
    const merged = mergeVerticalBlocks([
      { ...block(0, { x: 100, y: 0, w: 100, h: 20 }), sourceText: "upper" },
      outline,
      { ...block(2, { x: 100, y: 28, w: 100, h: 20 }), sourceText: "lower" }
    ], 100);

    expect(merged).toHaveLength(3);
    expect(merged.map((item) => item.sourceText)).toEqual(["upper", "", "lower"]);
  });

  it("caps vertical merging after three line heights", () => {
    const merged = mergeVerticalBlocks([
      block(0, { x: 100, y: 0, w: 100, h: 20 }),
      block(1, { x: 100, y: 24, w: 100, h: 20 }),
      block(2, { x: 100, y: 48, w: 100, h: 20 }),
      block(3, { x: 100, y: 72, w: 100, h: 20 })
    ], 100);

    expect(merged).toHaveLength(2);
    expect(merged[0]).toMatchObject({ lineCount: 3, rect: { y: 0, h: 68 } });
    expect(merged[1]).toMatchObject({ lineCount: 1, rect: { y: 72, h: 20 } });
  });

  it("keeps separate bubbles apart when their vertical gap exceeds the line-height threshold", () => {
    const merged = mergeVerticalBlocks([
      block(0, { x: 100, y: 10, w: 100, h: 20 }),
      block(1, { x: 100, y: 43, w: 100, h: 20 })
    ]);

    expect(merged).toHaveLength(2);
  });

  it("does not skip an intervening block when merging vertical paragraphs", () => {
    const merged = mergeVerticalBlocks([
      block(0, { x: 100, y: 10, w: 100, h: 10 }),
      block(1, { x: 0, y: 20, w: 20, h: 1 }),
      block(2, { x: 100, y: 21, w: 100, h: 10 })
    ]);

    expect(merged).toHaveLength(3);
  });

  it("caps a chained vertical merge at four median block heights", () => {
    const capped: number[] = [];
    const merged = mergeVerticalBlocks(Array.from({ length: 5 }, (_value, index) => block(index, { x: 100, y: index * 21, w: 100, h: 20 })), undefined, (blockId) => capped.push(blockId));

    expect(merged).toHaveLength(2);
    expect(merged[0]).toMatchObject({ rect: { y: 0, h: 62 }, lineCount: 3 });
    expect(merged[1]).toMatchObject({ rect: { y: 63, h: 41 }, lineCount: 2 });
    expect(capped).toEqual([3]);
  });

  it("requires one-line blocks and a gap of at most two pixels", () => {
    const multiLine = block(0, { x: 100, y: 10, w: 100, h: 20 });
    multiLine.lineCount = 2;
    const merged = mergeVerticalBlocks([multiLine, block(1, { x: 100, y: 32, w: 100, h: 20 })]);
    expect(merged).toHaveLength(2);

    expect(mergeVerticalBlocks([block(0, { x: 100, y: 10, w: 100, h: 20 }), block(1, { x: 100, y: 43, w: 100, h: 20 })])).toHaveLength(2);
  });

  it("allows the page-height cap to exceed three line heights when needed", () => {
    const capped: number[] = [];
    const merged = mergeVerticalBlocks([
      block(0, { x: 100, y: 0, w: 100, h: 20 }),
      block(1, { x: 100, y: 21, w: 100, h: 20 }),
      block(2, { x: 100, y: 42, w: 100, h: 20 })
    ], 100, (blockId) => capped.push(blockId));

    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ lineCount: 3, rect: { y: 0, h: 62 } });
    expect(capped).toEqual([]);
  });

  it("combines horizontal fragments before vertical paragraph merging", () => {
    const merged = mergeTextBlocks([
      block(0, { x: 10, y: 10, w: 20, h: 12 }),
      block(1, { x: 32, y: 10, w: 18, h: 12 }),
      block(2, { x: 10, y: 24, w: 40, h: 12 })
    ]);

    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ rect: { x: 10, y: 10, w: 40, h: 26 }, lineCount: 2 });
  });
});
