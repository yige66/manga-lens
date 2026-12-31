import { describe, expect, it } from "vitest";
import { createImageGeometry } from "../src/content/geometry.js";
import { applyParentPlates, countPageLayerWrappers, createRenderPassState, gatePlaceholderEntries, layerPositionStyles, nextRenderPass, placeTextRectsLargestFirst, replacePageLayer, resolveBlockOrientation } from "../src/content/overlay-host.js";
import { isPlaceholderTranslation } from "../src/providers/response.js";
import { hasWhiteBubbleContrast } from "../src/render/quality.js";
import type { TextBlock, TranslationEntry } from "../src/shared/contracts.js";

const entry = (translatedText: string) => ({
  id: 1,
  blockId: 6,
  sourceText: "handwriting",
  translatedText,
  textRect: { x: 0, y: 0, w: 1, h: 1 },
  style: { orientation: "h", color: "#111111", fill: "#ffffff", outline: 0, weight: 400, fontFamily: "sans", fontSize: 16, lineHeight: 1.18, align: "center", lineCount: 1, inferred: false } as const,
  confidence: 1,
  overflow: false,
  status: "translated" as const
});

const block = (id: number, x: number, y: number, w: number, h: number): TextBlock => ({
  id,
  rect: { x, y, w, h },
  source: "source",
  confidence: 1,
  textLikelihood: 1
} as unknown as TextBlock);

const renderedEntry = (id: number, blockId: number, translatedText: string): TranslationEntry => ({
  ...entry(translatedText),
  id,
  blockId
});

describe("overlay layer positioning", () => {
  it("waits for non-zero geometry before producing layer styles", () => {
    const zero = createImageGeometry({ borderBox: { x: 0, y: 0, w: 0, h: 0 }, natural: { width: 400, height: 200 } });
    expect(layerPositionStyles(zero)).toBeUndefined();

    const positioned = createImageGeometry({ borderBox: { x: 100, y: 120, w: 300, h: 200 }, natural: { width: 400, height: 200 }, objectFit: "contain" });
    expect(layerPositionStyles(positioned)).toEqual({
      wrapper: positioned.contentRect,
      canvas: { left: 0, top: 25, width: 300, height: 150 }
    });
  });
});

describe("overlay draw-time placeholder gate", () => {
  it("skips a placeholder entry before it can erase or draw", () => {
    const gated = gatePlaceholderEntries([entry("（文字无法辨认）")]);

    expect(gated.renderable).toEqual([]);
    expect(gated.skipped).toEqual([{ ...entry("（文字无法辨认）"), status: "skipped", warning: "placeholder" }]);
    expect(gated.skippedBlocks).toEqual([{ blockId: 6, reason: "placeholder" }]);
  });

  it("keeps a normal translation renderable", () => {
    const normal = entry("正常中文");
    const gated = gatePlaceholderEntries([normal]);

    expect(gated.renderable).toEqual([normal]);
    expect(gated.skipped).toEqual([]);
    expect(gated.skippedBlocks).toEqual([]);
  });

  it("uses the shared S72 placeholder matcher including full-width variants", () => {
    expect(isPlaceholderTranslation("［ｕｎｒｅａｄａｂｌｅ］")).toBe(true);
    expect(isPlaceholderTranslation("文字无法辨认")).toBe(true);
    expect(gatePlaceholderEntries([entry("cannot read")]).skipped[0]).toMatchObject({ status: "skipped", warning: "placeholder" });
  });

  it("recognizes decorative placeholder explanations", () => {
    expect(isPlaceholderTranslation("（装饰性图案，无可辨认文字）")).toBe(true);
  });

  it("recognizes no-text explanations in Chinese and English", () => {
    expect(isPlaceholderTranslation("（无文字）")).toBe(true);
    expect(isPlaceholderTranslation("decorative pattern")).toBe(true);
  });

  it("keeps normal translations containing decorative wording", () => {
    expect(isPlaceholderTranslation("这是一张装饰画")).toBe(false);
  });
});

describe("overlay layout collision placement", () => {
  const rect = (x: number, y: number, w = 40, h = 20) => ({ x, y, w, h });

  it("shifts a later intersecting text rect inside its block", () => {
    const placed = placeTextRectsLargestFirst([
      { id: 1, blockRect: rect(0, 0, 80, 40), textRect: rect(0, 0, 40, 20), fontSize: 20 },
      { id: 2, blockRect: rect(20, 0, 80, 40), textRect: rect(20, 0, 40, 20), fontSize: 20 }
    ]);

    expect(placed.every((item) => !item.skipped)).toBe(true);
    expect(placed[1].textRect.x).toBeGreaterThan(20);
    expect(placed[1].textRect.x).toBeGreaterThanOrEqual(20);
  });

  it("shrinks the font when all permitted shifts remain blocked", () => {
    const placed = placeTextRectsLargestFirst([
      { id: 1, blockRect: rect(0, 0, 60, 20), textRect: rect(0, 0, 40, 20), fontSize: 20 },
      { id: 2, blockRect: rect(0, 0, 60, 20), textRect: rect(0, 0, 40, 20), fontSize: 20 }
    ], (candidate, fontSize) => ({ ...candidate, fontSize, textRect: rect(fontSize === 17 ? 8 : 0, 0, fontSize === 17 ? 8 : 40, 20) }));

    expect(placed[1].skipped).toBe(false);
    expect(placed[1].fontSize).toBe(17);
  });

  it("skips a candidate after shifts and three font reductions fail", () => {
    const placed = placeTextRectsLargestFirst([
      { id: 1, blockRect: rect(0, 0, 40, 20), textRect: rect(0, 0, 40, 20), fontSize: 20 },
      { id: 2, blockRect: rect(0, 0, 40, 20), textRect: rect(0, 0, 40, 20), fontSize: 20 }
    ]);

    expect(placed[1]).toMatchObject({ skipped: true, warning: "layout-collision" });
  });

  it("forces horizontal orientation for wide blocks", () => {
    expect(resolveBlockOrientation({ x: 0, y: 0, w: 121, h: 100 }, "v")).toBe("h");
    expect(resolveBlockOrientation({ x: 0, y: 0, w: 120, h: 100 }, "v")).toBe("v");
  });
});

describe("overlay render pass lifecycle", () => {
  const rect = (x: number, y: number, w = 40, h = 20) => ({ x, y, w, h });
  it("starts every pass with empty placement and skip collections", () => {
    const first = createRenderPassState();
    first.placedTextRects.push({ x: 0, y: 0, w: 10, h: 10 });
    first.placedPlateRects.push({ x: 0, y: 0, w: 10, h: 10 });
    first.skippedBlocks.push({ blockId: 1, reason: "test" });
    first.renderedById.set(1, entry("first"));

    const second = createRenderPassState();
    expect(second.renderedById.size).toBe(0);
    expect(second.placedTextRects).toEqual([]);
    expect(second.placedPlateRects).toEqual([]);
    expect(second.skippedBlocks).toEqual([]);
  });

  it("increments the page render pass counter", () => {
    expect(nextRenderPass(undefined)).toBe(1);
    expect(nextRenderPass(1)).toBe(2);
    expect(nextRenderPass(2)).toBe(3);
  });

  it("keeps glyph placement count stable when a page is rendered twice", () => {
    const candidates = [
      { id: 1, blockRect: rect(0, 0, 80, 40), textRect: rect(0, 0, 40, 20), fontSize: 20 },
      { id: 2, blockRect: rect(20, 0, 80, 40), textRect: rect(20, 0, 40, 20), fontSize: 20 }
    ];
    const first = placeTextRectsLargestFirst(candidates);
    const second = placeTextRectsLargestFirst(candidates);
    expect(second.filter((item) => !item.skipped)).toHaveLength(first.filter((item) => !item.skipped).length);
    expect(second.map((item) => item.textRect)).toEqual(first.map((item) => item.textRect));
  });

  it("replaces a page wrapper instead of stacking a second one", () => {
    type FakeWrapper = {
      pageId?: string;
      removed: boolean;
      getAttribute(name: string): string | null;
      setAttribute(name: string, value: string): void;
      remove(): void;
    };
    const root = {
      children: [] as FakeWrapper[],
      append(wrapper: FakeWrapper) { this.children.push(wrapper); }
    };
    const makeWrapper = (): FakeWrapper => {
      const wrapper: FakeWrapper = {
        removed: false,
        getAttribute: (name) => name === "data-page-id" ? wrapper.pageId ?? null : null,
        setAttribute: (name, value) => { if (name === "data-page-id") wrapper.pageId = value; },
        remove: () => { wrapper.removed = true; root.children = root.children.filter((child) => child !== wrapper); }
      };
      return wrapper;
    };

    replacePageLayer(root as never, "page-1", makeWrapper() as never);
    expect(countPageLayerWrappers(root as never, "page-1")).toBe(1);
    const first = root.children[0];
    replacePageLayer(root as never, "page-1", makeWrapper() as never);

    expect(first.removed).toBe(true);
    expect(countPageLayerWrappers(root as never, "page-1")).toBe(1);
  });
});

describe("parent plate fallback", () => {
  const source = { width: 100, height: 100, data: new Uint8ClampedArray(100 * 100 * 4).fill(255) };
  const ink = (40 * 100 + 40) * 4;
  source.data.fill(0, ink, ink + 3);

  it.each([
    [68, 10, false],
    [80, 10, true],
    [80, 20, false],
    [75, 18, true]
  ] as const)("checks full coverage with %i%% bright and %i%% dark pixels", (bright, dark, full) => {
    const page = { width: 12, height: 12, data: new Uint8ClampedArray(12 * 12 * 4).fill(255) };
    const parent = block(1, 1, 1, 10, 10);
    const child = block(2, 3, 3, 4, 4);
    for (let i = 0; i < 100; i++) {
      const gray = i < bright ? 200 : i < bright + dark ? 80 : 199;
      const offset = ((1 + Math.floor(i / 10)) * page.width + 1 + i % 10) * 4;
      page.data.fill(gray, offset, offset + 3);
    }
    const pixels = new Uint8ClampedArray(page.data.length);

    const counts = { maskPlates: 0, rectPlates: 0 };
    expect(applyParentPlates(pixels, page, [child, parent], new Map([[1, renderedEntry(1, 2, "fragment…")]]), counts)).toBe(1);

    expect(counts).toEqual({ maskPlates: Number(!full), rectPlates: Number(full) });
    if (full) {
      expect(pixels.filter(value => value === 255)).toHaveLength(parent.rect.w * parent.rect.h * 4);
      for (let y = 1; y <= 10; y++) expect(pixels.slice((y * 12 + 1) * 4, (y * 12 + 11) * 4).every(value => value === 255)).toBe(true);
    } else {
      expect(pixels[(page.width + 1) * 4 + 3]).toBe(0);
      expect(pixels[(9 * page.width + 1) * 4 + 3]).toBe(255);
    }
  });

  it("rejects high dark coverage even with a reported 90% bright fraction", () => {
    // The two disjoint pixel classes cannot occupy 120% of a real crop.
    expect(hasWhiteBubbleContrast(0.9, 0.3)).toBe(false);
  });

  it("keeps the mask path for an artwork block with 30% bright pixels", () => {
    const page = { width: 12, height: 12, data: new Uint8ClampedArray(12 * 12 * 4).fill(0) };
    const parent = block(1, 1, 1, 10, 10);
    const child = block(2, 3, 3, 4, 4);
    for (let y = 1; y <= 3; y++) page.data.fill(255, (y * 12 + 1) * 4, (y * 12 + 11) * 4);
    const pixels = new Uint8ClampedArray(page.data.length);
    const counts = { maskPlates: 0, rectPlates: 0 };

    expect(applyParentPlates(pixels, page, [child, parent], new Map([[1, renderedEntry(1, 2, "fragment…")]]), counts)).toBe(1);

    expect(counts).toEqual({ maskPlates: 1, rectPlates: 0 });
    expect(pixels[(1 * 12 + 5) * 4 + 3]).toBe(0);
    expect(pixels[(8 * 12 + 5) * 4 + 3]).toBe(255);
  });

  it("clamps a white bubble's full plate to page bounds", () => {
    const page = { width: 8, height: 8, data: new Uint8ClampedArray(8 * 8 * 4).fill(255) };
    const parent = block(1, -5, -5, 10, 10);
    for (let y = 0; y < 5; y++) page.data.fill(200, y * 8 * 4, (y * 8 + 4) * 4).fill(199, (y * 8 + 4) * 4, (y * 8 + 5) * 4);
    const child = block(2, 0, 0, 1, 1);
    const pixels = new Uint8ClampedArray(page.data.length);
    const counts = { maskPlates: 0, rectPlates: 0 };

    expect(applyParentPlates(pixels, page, [child, parent], new Map([[1, renderedEntry(1, 2, "fragment…")]]), counts)).toBe(1);

    expect(counts).toEqual({ maskPlates: 0, rectPlates: 1 });
    const expected = new Uint8ClampedArray(page.data.length);
    for (let y = 0; y < 5; y++) expected.fill(255, y * 8 * 4, (y * 8 + 5) * 4);
    expect(pixels).toEqual(expected);
  });

  it("plates a larger untranslated parent for a rendered fragment", () => {
    const rendered = new Map([[1, renderedEntry(1, 2, "fragment…")]]);
    const pixels = new Uint8ClampedArray(100 * 100 * 4);

    const counts = { maskPlates: 0, rectPlates: 0 };
    const parentPlates = applyParentPlates(pixels, source, [block(2, 45, 45, 10, 10), block(1, 40, 40, 40, 40)], rendered, counts);

    expect(parentPlates).toBe(1);
    expect(counts).toEqual({ maskPlates: 0, rectPlates: 1 });
    expect(pixels[(45 * 100 + 45) * 4 + 3]).toBe(255);
    expect(rendered.get(1)?.warning).toBe("parent-plate");
    expect(Array.from(pixels.slice((40 * 100 + 40) * 4, (40 * 100 + 40) * 4 + 4))).toEqual([255, 255, 255, 255]);
  });

  it("uses only the mask when less than half the plate survives, skipping empty masks", () => {
    for (const hasInk of [true, false]) {
      const entry = { ...renderedEntry(1, 2, "fragment..."), textRect: { x: 10, y: 40, w: 40, h: 10 } };
      const rendered = new Map([[1, entry]]);
      const pixels = new Uint8ClampedArray(source.data.length);
      const page = { ...source, data: source.data.slice().fill(199) };
      if (hasInk) page.data.fill(0, ink, ink + 3);
      const counts = { maskPlates: 0, rectPlates: 0 };
      const parents = applyParentPlates(pixels, page, [block(2, 45, 45, 10, 10), block(1, 40, 40, 40, 40)], rendered, counts);
      expect(counts).toEqual({ maskPlates: Number(hasInk), rectPlates: 0 });
      expect(parents).toBe(Number(hasInk));
      expect(pixels[ink + 3]).toBe(hasInk ? 255 : 0);
      expect(pixels[(45 * 100 + 20) * 4 + 3]).toBe(0);
      if (!hasInk) expect(pixels.some(Boolean)).toBe(false);
    }
  });

  it("does not plate a parent for a complete translation", () => {
    const rendered = new Map([[1, renderedEntry(1, 2, "complete")]]);
    const pixels = new Uint8ClampedArray(100 * 100 * 4);

    expect(applyParentPlates(pixels, source, [block(2, 45, 45, 10, 10), block(1, 40, 40, 40, 40)], rendered, { maskPlates: 0, rectPlates: 0 })).toBe(0);
    expect(rendered.get(1)?.warning).toBeUndefined();
    expect(pixels.some((value) => value !== 0)).toBe(false);
  });

  it("does not plate a parent that already has a rendered translation", () => {
    const rendered = new Map([
      [1, renderedEntry(1, 2, "fragment…")],
      [2, renderedEntry(2, 1, "parent")]
    ]);
    const pixels = new Uint8ClampedArray(100 * 100 * 4);

    expect(applyParentPlates(pixels, source, [block(2, 45, 45, 10, 10), block(1, 40, 40, 40, 40)], rendered, { maskPlates: 0, rectPlates: 0 })).toBe(0);
    expect(rendered.get(1)?.warning).toBeUndefined();
    expect(pixels.some((value) => value !== 0)).toBe(false);
  });
});
