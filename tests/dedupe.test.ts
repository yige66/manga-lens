import { describe, expect, it } from "vitest";
import { chooseEraseResidualFallback, dedupeTranslationEntries } from "../src/render/dedupe.js";
import { eraseBlocks } from "../src/render/erase.js";
import { groupTranslationEntries } from "../src/render/groups.js";
import type { ImageDataLike } from "../src/detect/detect.js";
import { isLikelySmallLabel } from "../src/render/quality.js";
import type { TextBlock, TranslationEntry } from "../src/shared/contracts.js";

function block(id: number, rect: { x: number; y: number; w: number; h: number }): TextBlock {
  return {
    id,
    rect,
    normalizedBox: [0, 0, 1000, 1000],
    orientation: "h",
    sourceText: `source-${id}`,
    sourceLines: [`source-${id}`],
    strokeMask: { bounds: rect, encoding: "none", threshold: 130, dilationPx: 0 },
    foreground: "#202020",
    background: "#f0f0f0",
    confidence: 1,
    inverted: false,
    lineCount: 1,
    manual: false
  };
}

function entry(blockId: number, translatedText: string, sourceText = `source-${blockId}`): TranslationEntry {
  return {
    id: blockId,
    blockId,
    sourceText,
    translatedText,
    textRect: { x: 0, y: 0, w: 1, h: 1 },
    style: { orientation: "h", color: "#111111", fill: "#ffffff", outline: 0, weight: 400, fontFamily: "sans", fontSize: 16, lineHeight: 1.18, align: "center", lineCount: 1, inferred: false },
    confidence: 1,
    overflow: false,
    status: "translated"
  };
}

function raster(width: number, height: number): ImageDataLike {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < width * height; index++) {
    data[index * 4] = 240;
    data[index * 4 + 1] = 240;
    data[index * 4 + 2] = 240;
    data[index * 4 + 3] = 255;
  }
  return { data, width, height };
}

function addInk(source: ImageDataLike, rect: { x: number; y: number; w: number; h: number }): void {
  for (const offset of [3, 9]) for (let y = rect.y + offset; y < rect.y + offset + 3; y++) for (let x = rect.x + 2; x < rect.x + rect.w - 2; x++) {
    const index = (y * source.width + x) * 4;
    source.data[index] = 20;
    source.data[index + 1] = 20;
    source.data[index + 2] = 20;
  }
}

describe("translation dedupe and small labels", () => {
  it("selects the next-longest candidate from a deduped group after erase residual", () => {
    const survivor = entry(0, "短");
    const candidates = [entry(1, "longer candidate"), entry(2, "medium")];
    expect(chooseEraseResidualFallback([survivor], candidates, new Set([0]))).toMatchObject({ id: 1, blockId: 1 });
  });
  it("dedupes nearby full and truncated source detections even when translations differ", () => {
    const full = block(9, { x: 40, y: 80, w: 80, h: 50 });
    const truncated = block(11, { x: 46, y: 90, w: 40, h: 20 });
    const result = dedupeTranslationEntries(
      [full, truncated],
      [entry(9, "full translation", "THEN YOU'VE GOT NOTHING TO FEAR. LET'S HELP HER SOLVE THIS."), entry(11, "truncated translation", "THEN YOU'VE GOT NOTHING TO FEAR...")]
    );

    expect(result.entries.map((item) => item.blockId)).toEqual([9]);
    expect(result.skipped).toEqual([{ entryId: 11, blockId: 11, reason: "duplicate-fragment" }]);
  });

  it("keeps a contained parent when its translation is at least 1.3x the child", () => {
    const parent = block(12, { x: 20, y: 20, w: 236, h: 114 });
    const child = block(13, { x: 44, y: 24, w: 88, h: 33 });
    const result = dedupeTranslationEntries(
      [parent, child],
      [entry(12, "蓬莱家的本家每年都会在宅邸办两次晚宴，邀请全族人赴宴。", "HOURAI FAMILY HOLDS DINNERS"), entry(13, "每年两次，本家……", "HOURAI FAMILY HOSTS BANQUETS")]
    );

    expect(result.entries.map((item) => item.blockId)).toEqual([12]);
    expect(result.skipped).toContainEqual({ entryId: 13, blockId: 13, reason: "duplicate-region" });
  });

  it("keeps the contained child when the parent translation is shorter", () => {
    const parent = block(12, { x: 20, y: 20, w: 236, h: 114 });
    const child = block(13, { x: 44, y: 24, w: 88, h: 33 });
    const result = dedupeTranslationEntries(
      [parent, child],
      [entry(12, "主要部分", "HOURAI FAMILY HOLDS DINNERS"), entry(13, "每年两次，本家会在宅邸举办晚宴", "HOURAI FAMILY HOSTS BANQUETS")]
    );

    expect(result.entries.map((item) => item.blockId)).toEqual([13]);
    expect(result.skipped).toContainEqual({ entryId: 12, blockId: 12, reason: "duplicate-region" });
  });

  it("keeps the existing region priority when complete translations are near the 1.3 ratio", () => {
    const parent = block(12, { x: 20, y: 20, w: 236, h: 114 });
    const child = block(13, { x: 44, y: 24, w: 88, h: 33 });
    const result = dedupeTranslationEntries(
      [parent, child],
      [entry(12, "完整句子内容", "HOURAI FAMILY HOLDS DINNERS"), entry(13, "每年两次本家", "HOURAI FAMILY HOSTS BANQUETS")]
    );

    expect(result.entries.map((item) => item.blockId)).toEqual([13]);
    expect(result.skipped).toContainEqual({ entryId: 12, blockId: 12, reason: "duplicate-region" });
  });

  it("keeps distinct short translations that only share most characters", () => {
    const first = block(7, { x: 40, y: 80, w: 80, h: 50 });
    const second = block(8, { x: 100, y: 90, w: 40, h: 20 });
    const result = dedupeTranslationEntries(
      [first, second],
      [entry(7, "第8块测试译文"), entry(8, "第9块测试译文")]
    );

    expect(result.entries.map((item) => item.blockId)).toEqual([7, 8]);
    expect(result.skipped).toEqual([]);
  });

  it("anchors a source-overlap dedupe on the retained block while erasing both", () => {
    const full = block(9, { x: 40, y: 80, w: 80, h: 50 });
    const truncated = block(11, { x: 46, y: 90, w: 40, h: 20 });
    const deduped = dedupeTranslationEntries(
      [full, truncated],
      [entry(9, "full translation", "FULL SENTENCE"), entry(11, "truncated translation", "FULL...")]
    );
    const groups = groupTranslationEntries([full, truncated], deduped.entries, deduped.skipped.map((item) => item.blockId));

    expect(groups[0].blocks.map((item) => item.id)).toEqual([9, 11]);
    expect(groups[0].anchorRect).toEqual(full.rect);
  });

  it("keeps same-bubble translations that only share characters without containment", () => {
    const full = block(0, { x: 20, y: 20, w: 80, h: 30 });
    const fragment = block(1, { x: 74, y: 22, w: 40, h: 16 });
    const result = dedupeTranslationEntries(
      [full, fragment],
      [entry(0, "\u7532\u4e59\u4e19\u4e01\u620a\u5df1\u5e9a\u8f9b\u58ec"), entry(1, "\u7532\u4e59\u4e19\u4e01\u620a\u5df1\u5e9a\u58ec")]
    );

    expect(result.entries.map((item) => item.blockId)).toEqual([0, 1]);
    expect(result.skipped).toEqual([]);
  });

  it("chooses the longer translation even when its source text is shorter", () => {
    const full = block(0, { x: 20, y: 20, w: 80, h: 30 });
    const fragment = block(1, { x: 24, y: 22, w: 40, h: 16 });
    const result = dedupeTranslationEntries(
      [full, fragment],
      [entry(0, "\u7532\u4e59\u4e19\u4e01\u620a", "A"), entry(1, "\u7532\u4e59\u4e19\u4e01", "A MUCH LONGER SOURCE")]
    );

    expect(result.entries.map((item) => item.blockId)).toEqual([0]);
    expect(result.skipped).toEqual([{ entryId: 1, blockId: 1, reason: "duplicate-fragment" }]);
  });

  it("drops a single-character fragment when the same bubble has a longer entry", () => {
    const full = block(0, { x: 20, y: 20, w: 80, h: 30 });
    const fragment = block(1, { x: 24, y: 22, w: 12, h: 12 });
    const result = dedupeTranslationEntries(
      [full, fragment],
      [entry(0, "\u5b8c\u6574\u53e5\u5b50"), entry(1, "\u83b1")]
    );

    expect(result.entries.map((item) => item.blockId)).toEqual([0]);
    expect(result.skipped).toEqual([{ entryId: 1, blockId: 1, reason: "duplicate-fragment" }]);
  });

  it("drops a single-character entry from a tiny block contained by a longer bubble", () => {
    const full = block(0, { x: 603, y: 445, w: 70, h: 106 });
    const fragment = block(1, { x: 665, y: 445, w: 28, h: 16 });
    const result = dedupeTranslationEntries(
      [full, fragment],
      [entry(0, "\u84ec\u83b1\u5bb6\u5b85\u90b8\uff0c\u8bd7\u7ed8\u7684\u623f\u95f4"), entry(1, "\u83b1")]
    );

    expect(result.entries.map((item) => item.blockId)).toEqual([0]);
    expect(result.skipped).toEqual([{ entryId: 1, blockId: 1, reason: "duplicate-fragment" }]);
  });

  it("keeps similar text in separate bubbles that only touch at an edge", () => {
    const result = dedupeTranslationEntries(
      [block(0, { x: 0, y: 0, w: 20, h: 20 }), block(1, { x: 19, y: 18, w: 20, h: 20 })],
      [entry(0, "\u7532\u4e59\u4e19\u4e01"), entry(1, "\u7532\u4e59\u4e19")]
    );

    expect(result.entries.map((item) => item.blockId)).toEqual([0, 1]);
    expect(result.skipped).toEqual([]);
  });

  it("keeps the longer source when different translations overlap by region", () => {
    const longer = block(3, { x: 40, y: 80, w: 80, h: 50 });
    const shorter = block(4, { x: 46, y: 90, w: 40, h: 20 });
    const result = dedupeTranslationEntries(
      [longer, shorter],
      [entry(3, "第一层译文", "LONGER SOURCE SENTENCE"), entry(4, "第二层译文", "SHORT SOURCE")]
    );

    expect(result.entries.map((item) => item.blockId)).toEqual([3]);
    expect(result.skipped).toEqual([{ entryId: 4, blockId: 4, reason: "duplicate-region" }]);
  });

  it("keeps geometrically overlapping regions with unrelated source text", () => {
    const result = dedupeTranslationEntries(
      [block(30, { x: 0, y: 0, w: 100, h: 100 }), block(31, { x: 0, y: 45, w: 100, h: 100 })],
      [entry(30, "第一种译文", "ABCDEFGHIJ"), entry(31, "第二种译文", "UVWXYZPQRS")]
    );
    expect(result.entries.map((item) => item.blockId)).toEqual([30, 31]);
    expect(result.skipped).toEqual([]);
  });

  it("suppresses overlapping regions with similar source text", () => {
    const result = dedupeTranslationEntries(
      [block(30, { x: 0, y: 0, w: 100, h: 100 }), block(31, { x: 0, y: 45, w: 100, h: 100 })],
      [entry(30, "第一种译文", "HELLO WORLD"), entry(31, "第二种译文", "HELLO WORLE")]
    );
    expect(result.entries.map((item) => item.blockId)).toEqual([30]);
    expect(result.skipped).toEqual([{ entryId: 31, blockId: 31, reason: "duplicate-region" }]);
  });

  it("keeps contained regions when source similarity is low", () => {
    const result = dedupeTranslationEntries(
      [block(30, { x: 0, y: 0, w: 100, h: 100 }), block(31, { x: 20, y: 20, w: 40, h: 40 })],
      [entry(30, "第一种译文", "ABCDEFGHIJ"), entry(31, "第二种译文", "ABUVWXYZPQ")]
    );
    expect(result.entries.map((item) => item.blockId)).toEqual([30, 31]);
    expect(result.skipped).toEqual([]);
  });

  it("keeps both entries when their regions do not meet the overlap threshold", () => {
    const first = block(5, { x: 0, y: 0, w: 40, h: 20 });
    const second = block(6, { x: 20, y: 15, w: 40, h: 20 });
    const result = dedupeTranslationEntries([first, second], [entry(5, "甲乙丙丁", "FIRST SOURCE"), entry(6, "戊己庚辛", "SECOND SOURCE")]);

    expect(result.entries.map((item) => item.blockId)).toEqual([5, 6]);
    expect(result.skipped).toEqual([]);
  });

  it("drops a nearby shorter substring and records the dedup reason", () => {
    const result = dedupeTranslationEntries(
      [block(0, { x: 20, y: 20, w: 60, h: 18 }), block(1, { x: 22, y: 21, w: 62, h: 18 })],
      [entry(0, "我原本打算"), entry(1, "我原本打算去调查这件事")]
    );
    expect(result.entries.map((item) => item.blockId)).toEqual([1]);
    expect(result.skipped).toEqual([{ entryId: 0, blockId: 0, reason: "duplicate-fragment" }]);
  });

  it("keeps equal text in separate bubbles", () => {
    const result = dedupeTranslationEntries(
      [block(0, { x: 0, y: 0, w: 20, h: 12 }), block(1, { x: 200, y: 200, w: 20, h: 12 })],
      [entry(0, "审核中"), entry(1, "审核中")]
    );
    expect(result.entries).toHaveLength(2);
    expect(result.skipped).toEqual([]);
  });

  it("suppresses same-line detections by keeping the longer source text", () => {
    const first = block(20, { x: 40, y: 100, w: 80, h: 20 });
    const second = block(21, { x: 121, y: 101, w: 70, h: 19 });
    const result = dedupeTranslationEntries([first, second], [entry(20, "first", "LONG SOURCE TEXT"), entry(21, "second", "SHORT")]);
    expect(result.entries.map((item) => item.blockId)).toEqual([20]);
    expect(result.skipped).toEqual([{ entryId: 21, blockId: 21, reason: "duplicate-line" }]);
  });

  it("does not merge vertically distinct lines", () => {
    const first = block(22, { x: 40, y: 100, w: 80, h: 20 });
    const second = block(23, { x: 41, y: 114, w: 70, h: 20 });
    const result = dedupeTranslationEntries([first, second], [entry(22, "first", "LONG SOURCE TEXT"), entry(23, "second", "SHORT")]);
    expect(result.entries).toHaveLength(2);
    expect(result.skipped).toEqual([]);
  });

  it("keeps the compact duplicate as the anchor while erasing both duplicate blocks", () => {
    const large = block(9, { x: 40, y: 80, w: 80, h: 50 });
    const compact = block(11, { x: 30, y: 96, w: 20, h: 12 });
    const source = raster(500, 400);
    addInk(source, large.rect);
    addInk(source, compact.rect);

    const deduped = dedupeTranslationEntries([large, compact], [entry(9, "???"), entry(11, "???")]);
    expect(deduped.entries.map((item) => item.blockId)).toEqual([11]);
    expect(deduped.skipped).toEqual([{ entryId: 9, blockId: 9, reason: "duplicate-fragment" }]);

    const groups = groupTranslationEntries([large, compact], deduped.entries, deduped.skipped.map((item) => item.blockId));
    expect(groups).toHaveLength(1);
    expect(groups[0].blocks.map((item) => item.id)).toEqual([9, 11]);
    expect(groups[0].anchorRect).toEqual(compact.rect);

    const erased = eraseBlocks(source, groups[0].blocks, {}, groups[0].layoutRect);
    const compactInk = (compact.rect.y + 4) * source.width + compact.rect.x + 4;
    expect(erased.mask[compactInk]).toBe(1);
    expect(erased.imageData.data[compactInk * 4]).toBe(240);
  });

  it("marks a compact short source label as non-renderable", () => {
    expect(isLikelySmallLabel(block(2, { x: 0, y: 0, w: 40, h: 12 }), entry(2, "莱", "URAI"))).toBe(true);
    expect(isLikelySmallLabel(block(3, { x: 0, y: 0, w: 40, h: 12 }), entry(3, "莱", "莱"))).toBe(false);
    expect(isLikelySmallLabel(block(4, { x: 0, y: 0, w: 80, h: 20 }), entry(4, "莱", "URAI"))).toBe(false);
  });

  it("renders a long source sentence even when its block is tiny", () => {
    expect(isLikelySmallLabel(
      block(5, { x: 0, y: 0, w: 40, h: 12 }),
      entry(5, "十年前，我母亲死在这张床上。", "TEN YEARS AGO, MY MOTHER DIED ON THIS BED.")
    )).toBe(false);
  });
});
