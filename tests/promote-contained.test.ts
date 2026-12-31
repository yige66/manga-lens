import { describe, expect, it } from "vitest";
import { promoteContainedTranslations } from "../src/content/overlay-host.js";
import type { TextBlock, TranslationEntry } from "../src/shared/contracts.js";
import type { TranslationGroup } from "../src/render/groups.js";

function block(id: number, x: number, y: number, w: number, h: number): TextBlock {
  return { id, rect: { x, y, w, h }, source: "detect", confidence: 1, textLikelihood: 0.9 } as unknown as TextBlock;
}

function entry(id: number, blockId: number, text: string, status: TranslationEntry["status"] = "translated"): TranslationEntry {
  return {
    id,
    blockId,
    sourceText: text,
    translatedText: text,
    status,
    style: { fontSize: 16, orientation: "h", align: "center", color: "#111", outline: 0, outlineColor: "#fff", lineHeight: 1.2, weight: 600, fontFamily: "system", shadow: 0, shadowColor: "#000" },
  } as unknown as TranslationEntry;
}

function group(id: number, blocks: TextBlock[], entries: TranslationEntry[], eraseBlocks = blocks, rect = blocks[0].rect): TranslationGroup {
  return { id, blocks, rect, layoutRect: rect, entries, text: entries.map((item) => item.translatedText).join("\n"), preferredLines: [], sharedLayout: true, anchorRect: rect, eraseBlocks, eraseRect: rect } as unknown as TranslationGroup;
}

describe("promoteContainedTranslations", () => {
  it("swaps a rendered fragment for the fuller orphaned parent translation", () => {
    const parent = block(12, 351, 566, 236, 114);
    const child = block(13, 372, 567, 88, 33);
    const parentEntry = entry(12, 12, "蓬莱家的本家每年都会在自家宅邸举办两次晚宴，邀请全族人参加。");
    const childEntry = entry(13, 13, "每年两次，本家……");
    const groups = [group(0, [child], [childEntry])];
    const renderedById = new Map<number, TranslationEntry>();
    const skippedBlocks: Array<{ blockId: number; reason: string }> = [];

    promoteContainedTranslations(groups, [parentEntry, childEntry], new Map([[12, parent], [13, child]]), renderedById, skippedBlocks);

    expect(groups[0].entries[0].id).toBe(12);
    expect(groups[0].blocks[0].id).toBe(12);
    expect(groups[0].rect).toEqual(parent.rect);
    expect(renderedById.get(13)?.status).toBe("skipped");
    expect(renderedById.get(13)?.warning).toBe("superseded-by-parent");
    expect(skippedBlocks).toEqual([{ blockId: 13, reason: "superseded-by-parent" }]);
    expect((globalThis as unknown as { __mlPromote?: Array<Record<string, unknown>> }).__mlPromote?.[0]).toMatchObject({ called: true, entries: [12, 13], entryBlockIds: [12, 13], groups: 1 });
  });

  it("keeps the contained entry when its translation is not much shorter", () => {
    const parent = block(12, 351, 566, 236, 114);
    const child = block(13, 372, 567, 88, 33);
    const parentEntry = entry(12, 12, "蓬莱家每年办两次晚宴。");
    const childEntry = entry(13, 13, "每年两次本家晚宴。");
    const groups = [group(0, [child], [childEntry])];
    const renderedById = new Map<number, TranslationEntry>();

    promoteContainedTranslations(groups, [parentEntry, childEntry], new Map([[12, parent], [13, child]]), renderedById, []);

    expect(groups[0].entries[0].id).toBe(13);
    expect(renderedById.size).toBe(0);
  });

  it("ignores entries that are already grouped", () => {
    const parent = block(12, 351, 566, 236, 114);
    const child = block(13, 372, 567, 88, 33);
    const parentEntry = entry(12, 12, "蓬莱家的本家每年都会在自家宅邸举办两次晚宴，邀请全族人参加。");
    const childEntry = entry(13, 13, "每年两次，本家……");
    const groups = [group(0, [parent], [parentEntry])];
    const renderedById = new Map<number, TranslationEntry>();

    promoteContainedTranslations(groups, [parentEntry, childEntry], new Map([[12, parent], [13, child]]), renderedById, []);

    expect(groups[0].entries[0].id).toBe(12);
    expect(renderedById.size).toBe(0);
  });

  it("promotes a parent that was retained only for erase coverage", () => {
    const parent = block(12, 351, 566, 236, 114);
    const child = block(13, 372, 567, 88, 33);
    const parentEntry = entry(12, 12, "蓬莱家的本家每年都会在自家宅邸举办两次晚宴，邀请全族人参加。");
    const childEntry = entry(13, 13, "每年两次，本家……");
    const groups = [group(0, [child, parent], [childEntry], [child, parent])];
    groups[0].eraseRect = child.rect;

    promoteContainedTranslations(groups, [parentEntry, childEntry], new Map([[12, parent], [13, child]]), new Map(), []);

    expect(groups[0].entries.map((item) => item.blockId)).toEqual([12]);
    expect(groups[0].blocks.map((item) => item.id)).toEqual([12]);
    expect(groups[0].eraseBlocks.map((item) => item.id)).toContain(12);
    expect(groups[0].eraseRect.w).toBeGreaterThan(child.rect.w);
  });

  it("promotes when the second group entry is contained", () => {
    const parent = block(12, 0, 0, 240, 120);
    const outside = block(14, 400, 400, 40, 30);
    const contained = block(13, 20, 20, 80, 30);
    const parentEntry = entry(12, 12, "蓬莱家的本家每年都会在自家宅邸举办两次晚宴，邀请全族人参加。");
    const outsideEntry = entry(14, 14, "旁边的小标签");
    const containedEntry = entry(13, 13, "每年两次，本家……");
    const groups = [group(0, [outside, contained], [outsideEntry, containedEntry])];
    const renderedById = new Map<number, TranslationEntry>();
    const skippedBlocks: Array<{ blockId: number; reason: string }> = [];

    promoteContainedTranslations(groups, [parentEntry, outsideEntry, containedEntry], new Map([[12, parent], [13, contained], [14, outside]]), renderedById, skippedBlocks);

    expect(groups[0].entries.map((item) => item.id)).toEqual([12]);
    expect(renderedById.get(13)?.warning).toBe("superseded-by-parent");
    expect((globalThis as unknown as { __mlPromote?: Array<Record<string, unknown>> }).__mlPromote?.[1]).toMatchObject({
      orphanBlock: 12,
      groupFirstBlock: 14,
      containedAny: true,
      containedFirst: false,
      groupRectRatio: 0,
      areaOk: true,
      verdict: "promoted"
    });
  });

  it("promotes when the first block has 90 percent overlap despite a 70 percent group rect", () => {
    const parent = block(12, 0, 0, 100, 100);
    const first = block(13, -5, 0, 100, 100);
    const parentEntry = entry(12, 12, "蓬莱家的本家每年都会在自家宅邸举办两次晚宴，邀请全族人参加。");
    const childEntry = entry(13, 13, "每年两次，本家……");
    const groups = [group(0, [first], [childEntry], [first], { x: -5, y: 0, w: 138, h: 100 })];
    const renderedById = new Map<number, TranslationEntry>();

    promoteContainedTranslations(groups, [parentEntry, childEntry], new Map([[12, parent], [13, first]]), renderedById, []);

    expect(groups[0].entries[0].id).toBe(12);
    expect(renderedById.get(13)?.warning).toBe("superseded-by-parent");
    expect((globalThis as unknown as { __mlPromote?: Array<Record<string, unknown>> }).__mlPromote?.[1]).toMatchObject({
      orphanBlock: 12,
      groupFirstBlock: 13,
      containedAny: false,
      containedFirst: true,
      groupRectRatio: expect.closeTo(10000 / 13800, 6),
      areaOk: true,
      verdict: "promoted"
    });
  });

  it("keeps a disjoint group and records not-contained", () => {
    const parent = block(12, 0, 0, 100, 80);
    const outside = block(13, 200, 200, 20, 20);
    const parentEntry = entry(12, 12, "蓬莱家的本家每年都会在自家宅邸举办两次晚宴，邀请全族人参加。");
    const childEntry = entry(13, 13, "每年两次，本家……");
    const groups = [group(0, [outside], [childEntry])];
    const renderedById = new Map<number, TranslationEntry>();

    promoteContainedTranslations(groups, [parentEntry, childEntry], new Map([[12, parent], [13, outside]]), renderedById, []);

    expect(groups[0].entries[0].id).toBe(13);
    expect(renderedById.size).toBe(0);
    expect((globalThis as unknown as { __mlPromote?: Array<Record<string, unknown>> }).__mlPromote?.[1]).toMatchObject({
      orphanBlock: 12,
      groupFirstBlock: 13,
      containedAny: false,
      containedFirst: false,
      groupRectRatio: 0,
      areaOk: true,
      verdict: "not-contained"
    });
  });
});
