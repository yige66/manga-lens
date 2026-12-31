import { describe, expect, it } from "vitest";
import { analyzeFlatness, applyEraseFillTextStyle, buildPageInkMask, canDrawAfterErase, drawErasePlate, eraseBlock, eraseBlocks, getEraseRect, getEraseResidualPlateRect, postEraseRecheck, textColorForFill } from "../src/render/erase.js";
import type { ImageDataLike } from "../src/detect/detect.js";
import type { TextBlock } from "../src/shared/contracts.js";
import type { GroupEraseResult } from "../src/render/erase.js";

function fixture(): ImageDataLike {
  const width = 64, height = 48;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) { data[i * 4] = 235; data[i * 4 + 1] = 228; data[i * 4 + 2] = 214; data[i * 4 + 3] = 255; }
  for (let y = 30; y < 40; y++) for (let x = 20; x < 42; x++) { const i = (y * width + x) * 4; data[i] = 20; data[i + 1] = 22; data[i + 2] = 25; }
  for (let x = 12; x < 52; x++) for (let y = 10; y < 26; y++) { const i = (y * width + x) * 4; data[i] = 110; data[i + 1] = 105; data[i + 2] = 100; }
  return { data, width, height };
}

const block: TextBlock = { id: 0, rect: { x: 16, y: 8, w: 32, h: 32 }, normalizedBox: [250, 166, 500, 666], orientation: "h", sourceText: "原文", sourceLines: ["原文"], strokeMask: { bounds: { x: 16, y: 8, w: 32, h: 32 }, encoding: "none", threshold: 130, dilationPx: 0 }, foreground: "#141619", background: "#ebe4d6", confidence: 1, inverted: false, lineCount: 1, manual: false };

function makeBlock(rect: { x: number; y: number; w: number; h: number }, id = 0): TextBlock {
  return { ...block, id, rect, normalizedBox: [0, 0, 1000, 1000], strokeMask: { ...block.strokeMask, bounds: rect } };
}

function sparseEraseResult(imageData: ImageDataLike): GroupEraseResult {
  return {
    imageData,
    mask: new Uint8Array(imageData.width * imageData.height),
    fill: [248, 248, 248],
    threshold: 175,
    dilationPx: 1,
    changedPx: 0,
    outsideChangedPx: 0,
    residualPct: 0,
    eraseResidual: 0,
    maskCoveragePct: 0,
    skippedBlocks: []
  };
}

function sparseSource(darkPixels: number): ImageDataLike {
  const width = 64, height = 64;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = 248;
    data[i * 4 + 1] = 248;
    data[i * 4 + 2] = 248;
    data[i * 4 + 3] = 255;
  }
  for (let i = 0; i < darkPixels; i++) {
    const x = 3 + i * 5;
    const y = 3 + i * 5;
    const offset = (y * width + x) * 4;
    data[offset] = 20;
    data[offset + 1] = 20;
    data[offset + 2] = 20;
  }
  return { width, height, data };
}

describe("stroke erasing", () => {
  it("bounds group erasure to six pixels and keeps a radius-ten halo inside the block", () => {
    const source = sparseSource(0);
    const page = { x: 0, y: 0, w: 64, h: 64 };
    const small = makeBlock({ x: 22, y: 22, w: 20, h: 20 });
    for (let y = 23; y < 30; y++) for (let x = 22; x < 30; x++) {
      const i = (y * 64 + x) * 4;
      source.data.fill(20, i, i + 3);
    }
    const result = eraseBlocks(source, [small], { dilationPx: 10, fill: [230, 230, 230] }, page);
    expect(result.changedPx).toBeGreaterThan(0);
    const outside = (i: number, pad: number) => {
      const x = i % source.width, y = Math.floor(i / source.width);
      return x < 22 - pad || x >= 42 + pad || y < 22 - pad || y >= 42 + pad;
    };
    expect(result.mask.some((bit, i) => bit && outside(i, 0))).toBe(false);
    expect(result.imageData.data.some((v, i) => v !== source.data[i] && outside(Math.floor(i / 4), 6))).toBe(false);
  });

  it("still clears normal dialogue at the likelihood threshold", () => {
    const result = eraseBlocks(fixture(), [{ ...block, sourceText: "Bye!", textLikelihood: 0.05 }]);
    expect(canDrawAfterErase(result)).toBe(true);
    expect(result.imageData.data[(34 * 64 + 30) * 4]).toBe(result.fill[0]);
  });

  it("builds one reusable two-times downsampled page ink mask", () => {
    const source: ImageDataLike = { width: 4, height: 4, data: new Uint8ClampedArray(4 * 4 * 4) };
    for (let i = 0; i < 16; i++) {
      source.data[i * 4] = 240;
      source.data[i * 4 + 1] = 240;
      source.data[i * 4 + 2] = 240;
      source.data[i * 4 + 3] = 255;
    }
    source.data[(1 * 4 + 1) * 4] = 10;
    source.data[(1 * 4 + 1) * 4 + 1] = 10;
    source.data[(1 * 4 + 1) * 4 + 2] = 10;
    const mask = buildPageInkMask(source);
    expect(mask.scale).toBe(2);
    expect(mask.width).toBe(2);
    expect(mask.height).toBe(2);
    expect(mask.data[0]).toBe(1);
    expect(mask.data[3]).toBe(0);
  });

  it("uses the expanded erase geometry without changing the layout anchor", () => {
    const source = fixture();
    const banner = makeBlock({ x: 20, y: 10, w: 20, h: 8 });
    banner.layoutRect = { ...banner.rect };
    banner.anchorRect = { ...banner.rect };
    banner.eraseRect = { x: 8, y: 10, w: 44, h: 8 };

    expect(getEraseRect(source, banner)).toEqual(banner.eraseRect);
    eraseBlock(source, banner, { openingSize: 3, dilationPx: 0 });
    expect(banner.anchorRect).toEqual({ x: 20, y: 10, w: 20, h: 8 });
    expect(banner.rect).toEqual(banner.layoutRect);
  });
  it("forces contrasting text and a one-pixel outline for dark and light erase fills", () => {
    const dark = { color: "#333333", outline: 0, outlineColor: undefined as string | undefined };
    applyEraseFillTextStyle(dark, [8, 9, 10]);
    expect(dark).toEqual({ color: "#ffffff", outline: 1, outlineColor: "rgba(0,0,0,0.45)" });

    const light = { color: "#333333", outline: 0, outlineColor: undefined as string | undefined };
    applyEraseFillTextStyle(light, [248, 247, 246]);
    expect(light).toEqual({ color: "#1a1a1a", outline: 1, outlineColor: "rgba(255,255,255,0.5)" });
  });

  it("keeps the existing contrast decision in the middle luminance band", () => {
    const style = { color: "#767676", outline: 2, outlineColor: "#123456" };
    applyEraseFillTextStyle(style, [128, 128, 128]);
    expect(style).toEqual({ color: "#767676", outline: 2, outlineColor: "#123456" });
  });

  it("samples black banner fill and chooses white text", () => {
    const width = 48, height = 24;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) { data[i * 4] = 8; data[i * 4 + 1] = 9; data[i * 4 + 2] = 10; data[i * 4 + 3] = 255; }
    for (let y = 10; y < 14; y++) for (let x = 12; x < 36; x++) { const offset = (y * width + x) * 4; data[offset] = 248; data[offset + 1] = 248; data[offset + 2] = 248; }
    const result = eraseBlock({ width, height, data }, { ...makeBlock({ x: 12, y: 8, w: 24, h: 8 }), inverted: true }, { openingSize: 3, dilationPx: 0 });
    expect(result.fill).toEqual([8, 9, 10]);
    expect(textColorForFill(result.fill)).toBe("#ffffff");
  });

  it("samples white background ring and chooses dark text", () => {
    const width = 48, height = 24;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) { data[i * 4] = 248; data[i * 4 + 1] = 247; data[i * 4 + 2] = 246; data[i * 4 + 3] = 255; }
    for (let y = 10; y < 14; y++) for (let x = 12; x < 36; x++) { const offset = (y * width + x) * 4; data[offset] = 12; data[offset + 1] = 13; data[offset + 2] = 14; }
    const result = eraseBlock({ width, height, data }, makeBlock({ x: 12, y: 8, w: 24, h: 8 }), { openingSize: 3, dilationPx: 0 });
    expect(result.fill).toEqual([248, 247, 246]);
    expect(textColorForFill(result.fill)).toBe("#111111");
  });

  it("uses the fallback ink as an erase mask instead of reporting a false success", () => {
    const width = 40;
    const height = 24;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) { data[i * 4] = 245; data[i * 4 + 1] = 245; data[i * 4 + 2] = 245; data[i * 4 + 3] = 255; }
    for (let y = 11; y < 13; y++) for (let x = 8; x < 32; x++) {
      const offset = (y * width + x) * 4;
      data[offset] = 20; data[offset + 1] = 20; data[offset + 2] = 20;
    }
    const source: ImageDataLike = { width, height, data };
    const result = eraseBlock(source, makeBlock({ x: 4, y: 6, w: 32, h: 12 }), { openingSize: 15, dilationPx: 0 });

    expect(result.skippedReason).toBeUndefined();
    expect(result.changedPx).toBeGreaterThan(0);
    expect(result.residualPct).toBeLessThan(1);
  });

  it("expands wide block erasing across the full banner row until blank runs", () => {
    const width = 160;
    const height = 40;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) { data[i * 4] = 245; data[i * 4 + 1] = 245; data[i * 4 + 2] = 245; data[i * 4 + 3] = 255; }
    for (let y = 18; y < 21; y++) for (let x = 20; x < 141; x++) {
      const offset = (y * width + x) * 4;
      data[offset] = 20; data[offset + 1] = 20; data[offset + 2] = 20;
    }
    const source: ImageDataLike = { width, height, data };
    const result = eraseBlock(source, makeBlock({ x: 50, y: 14, w: 60, h: 10 }), { openingSize: 15, dilationPx: 0 });

    expect(result.skippedReason).toBeUndefined();
    expect(result.imageData.data[(19 * width + 25) * 4]).toBe(245);
    expect(result.imageData.data[(19 * width + 135) * 4]).toBe(245);
    expect(result.residualPct).toBeLessThanOrEqual(2);
  });

  it("aligns a wide erase band to ink rows when the detector rect is vertically offset", () => {
    const width = 160;
    const height = 40;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) { data[i * 4] = 245; data[i * 4 + 1] = 245; data[i * 4 + 2] = 245; data[i * 4 + 3] = 255; }
    for (let y = 20; y < 23; y++) for (let x = 20; x < 141; x++) {
      const offset = (y * width + x) * 4;
      data[offset] = 20; data[offset + 1] = 20; data[offset + 2] = 20;
    }
    const source: ImageDataLike = { width, height, data };
    const result = eraseBlock(source, makeBlock({ x: 50, y: 10, w: 60, h: 10 }), { openingSize: 15, dilationPx: 0 });

    expect(result.skippedReason).toBeUndefined();
    expect(result.imageData.data[(21 * width + 25) * 4]).toBe(245);
    expect(result.imageData.data[(21 * width + 135) * 4]).toBe(245);
    expect(result.eraseResidual).toBeLessThanOrEqual(2);
  });

  it("caps wide horizontal expansion at eighty percent of the image width", () => {
    const width = 200;
    const height = 40;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) { data[i * 4] = 245; data[i * 4 + 1] = 245; data[i * 4 + 2] = 245; data[i * 4 + 3] = 255; }
    for (let y = 18; y < 21; y++) for (let x = 20; x < 191; x++) {
      const offset = (y * width + x) * 4;
      data[offset] = 20; data[offset + 1] = 20; data[offset + 2] = 20;
    }
    const result = eraseBlock({ width, height, data }, makeBlock({ x: 70, y: 14, w: 70, h: 10 }), { openingSize: 15, dilationPx: 0, fill: [245, 245, 245] });
    expect(result.skippedReason).toBeUndefined();
    expect(result.imageData.data[(19 * width + 160) * 4]).toBe(245);
    expect(result.imageData.data[(19 * width + 185) * 4]).toBe(20);
  });

  it("expands horizontal ink for a short narrow block", () => {
    const width = 80;
    const height = 32;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) { data[i * 4] = 245; data[i * 4 + 1] = 245; data[i * 4 + 2] = 245; data[i * 4 + 3] = 255; }
    for (let y = 15; y < 17; y++) for (let x = 22; x < 43; x++) {
      const offset = (y * width + x) * 4;
      data[offset] = 20; data[offset + 1] = 20; data[offset + 2] = 20;
    }
    const result = eraseBlock({ width, height, data }, makeBlock({ x: 30, y: 14, w: 4, h: 4 }), { openingSize: 3, dilationPx: 0 });

    expect(result.skippedReason).toBeUndefined();
    expect(result.imageData.data[(15 * width + 23) * 4]).toBe(245);
    expect(result.imageData.data[(15 * width + 41) * 4]).toBe(245);
    expect(result.eraseResidual).toBeLessThanOrEqual(2);
  });

  it("stops horizontal expansion at a long panel border", () => {
    const width = 80;
    const height = 32;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) { data[i * 4] = 245; data[i * 4 + 1] = 245; data[i * 4 + 2] = 245; data[i * 4 + 3] = 255; }
    for (let y = 0; y < height; y++) {
      const offset = (y * width + 28) * 4;
      data[offset] = 20; data[offset + 1] = 20; data[offset + 2] = 20;
    }
    for (let y = 15; y < 17; y++) for (let x = 22; x < 28; x++) {
      const offset = (y * width + x) * 4;
      data[offset] = 20; data[offset + 1] = 20; data[offset + 2] = 20;
    }
    for (let y = 15; y < 17; y++) {
      const offset = (y * width + 29) * 4;
      data[offset] = 20; data[offset + 1] = 20; data[offset + 2] = 20;
    }
    for (let y = 15; y < 17; y++) for (let x = 30; x < 35; x++) {
      const offset = (y * width + x) * 4;
      data[offset] = 20; data[offset + 1] = 20; data[offset + 2] = 20;
    }
    const result = eraseBlock({ width, height, data }, makeBlock({ x: 30, y: 14, w: 5, h: 4 }), { openingSize: 3, dilationPx: 0 });

    expect(result.skippedReason).toBeUndefined();
    expect(result.imageData.data[(15 * width + 28) * 4]).toBe(20);
    expect(result.imageData.data[(15 * width + 29) * 4]).toBe(245);
    expect(result.imageData.data[(15 * width + 25) * 4]).toBe(20);
  });

  it("marks a block when dark pixels remain after erasing", () => {
    const source = fixture();
    const result = eraseBlock(source, makeBlock({ x: 16, y: 8, w: 32, h: 32 }), { openingSize: 15, dilationPx: 0, fill: [20, 20, 20] });

    expect(result.eraseResidual).toBeGreaterThan(2);
    expect(result.skippedReason).toBe("erase-residual");
  });

  it("blocks text drawing when any erase block is skipped", () => {
    const result = eraseBlocks(fixture(), [makeBlock({ x: 0, y: 0, w: 8, h: 8 }, 11)]);

    expect(result.skippedBlocks).toEqual([{ blockId: 11, reason: "mask-coverage-low" }]);
    expect(canDrawAfterErase(result)).toBe(false);
  });

  it("changes only original stroke pixels inside the block and reports zero outside changes", () => {
    const source = fixture();
    const result = eraseBlock(source, block, { openingSize: 15, dilationPx: 1 });
    expect(result.outsideChangedPx).toBe(0);
    expect(result.changedPx).toBeGreaterThan(0);
    expect(result.residualPct).toBeLessThanOrEqual(2);
    const outside = (x: number, y: number) => x < block.rect.x || x >= block.rect.x + block.rect.w || y < block.rect.y || y >= block.rect.y + block.rect.h;
    for (let y = 0; y < source.height; y++) for (let x = 0; x < source.width; x++) if (outside(x, y)) {
      const i = (y * source.width + x) * 4;
      expect(result.imageData.data[i]).toBe(source.data[i]);
      expect(result.imageData.data[i + 1]).toBe(source.data[i + 1]);
      expect(result.imageData.data[i + 2]).toBe(source.data[i + 2]);
    }
  });

  it("preserves a thick surrounding line removed by the opening filter", () => {
    const source = fixture();
    const result = eraseBlock(source, block, { openingSize: 15, dilationPx: 1 });
    const i = (16 * source.width + 30) * 4;
    expect(result.imageData.data[i]).toBe(source.data[i]);
    expect(result.imageData.data[i + 1]).toBe(source.data[i + 1]);
    expect(result.imageData.data[i + 2]).toBe(source.data[i + 2]);
  });

  it("skips masks with abnormally low or high coverage", () => {
    const low = eraseBlock(fixture(), makeBlock({ x: 0, y: 0, w: 8, h: 8 }, 1));
    expect(low.skippedReason).toBe("mask-coverage-low");
    expect(low.changedPx).toBe(0);
    const dark: ImageDataLike = { width: 8, height: 8, data: new Uint8ClampedArray(8 * 8 * 4) };
    for (let i = 0; i < 64; i++) { dark.data[i * 4] = 10; dark.data[i * 4 + 1] = 10; dark.data[i * 4 + 2] = 10; dark.data[i * 4 + 3] = 255; }
    const high = eraseBlock(dark, makeBlock({ x: 0, y: 0, w: 8, h: 8 }, 2));
    expect(high.skippedReason).toBe("mask-coverage-high");
    expect(high.changedPx).toBe(0);
  });


  it("skips erasing when the block background is not uniform", () => {
    const source: ImageDataLike = { width: 20, height: 20, data: new Uint8ClampedArray(20 * 20 * 4) };
    for (let y = 0; y < 20; y++) for (let x = 0; x < 20; x++) {
      const i = (y * 20 + x) * 4;
      const value = x < 10 ? 180 : 252;
      source.data[i] = value; source.data[i + 1] = value; source.data[i + 2] = value; source.data[i + 3] = 255;
    }
    const result = eraseBlock(source, makeBlock({ x: 0, y: 0, w: 20, h: 20 }, 9));
    expect(result.skippedReason).toBe("background-busy");
    expect(result.changedPx).toBe(0);
  });
  it("does nothing when a group has no entries to erase", () => {
    const result = eraseBlocks(fixture(), []);
    expect(result.changedPx).toBe(0);
    expect(result.skippedBlocks).toEqual([]);
    expect(result.eraseStages).toEqual(expect.objectContaining({
      maskBuild: expect.any(Number),
      perGroupErase: expect.any(Number),
      halo: expect.any(Number),
      residual: expect.any(Number)
    }));
  });

  it("reports residual ink left by a skipped neighboring candidate inside the expanded region", () => {
    const source: ImageDataLike = { width: 40, height: 20, data: new Uint8ClampedArray(40 * 20 * 4) };
    for (let i = 0; i < 40 * 20; i++) { source.data[i * 4] = 245; source.data[i * 4 + 1] = 245; source.data[i * 4 + 2] = 245; source.data[i * 4 + 3] = 255; }
    const translated = makeBlock({ x: 4, y: 6, w: 12, h: 8 }, 1);
    for (let y = 8; y < 12; y++) for (let x = 7; x < 13; x++) {
      const offset = (y * source.width + x) * 4;
      source.data[offset] = 20; source.data[offset + 1] = 20; source.data[offset + 2] = 20;
    }
    const filteredCandidate = makeBlock({ x: 21, y: 8, w: 8, h: 8 }, 2);
    const residueOffset = (10 * source.width + 23) * 4;
    source.data[residueOffset] = 20; source.data[residueOffset + 1] = 20; source.data[residueOffset + 2] = 20;
    const result = eraseBlocks(source, [translated, filteredCandidate], {}, { x: 4, y: 6, w: 25, h: 10 });

    expect(result.skippedBlocks).toContainEqual({ blockId: 2, reason: "mask-coverage-low" });
    expect(result.residualPct).toBeGreaterThan(0);
  });

  it("limits the second erase even when a source label continues beyond the margin", () => {
    const width = 80, height = 30;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) { data[i * 4] = 248; data[i * 4 + 1] = 248; data[i * 4 + 2] = 248; data[i * 4 + 3] = 255; }
    for (let y = 11; y < 15; y++) for (let x = 20; x < 56; x++) {
      const offset = (y * width + x) * 4;
      data[offset] = 20; data[offset + 1] = 20; data[offset + 2] = 20;
    }
    const source: ImageDataLike = { width, height, data };
    const block = makeBlock({ x: 40, y: 9, w: 10, h: 8 }, 41);
    const erased = eraseBlocks(source, [block]);
    const checked = postEraseRecheck(source, erased, block, { x: 35, y: 9, w: 14, h: 8 });

    expect(checked.retried).toBe(true);
    expect(checked.postEraseResidualPixels).toBe(4);
    expect(checked.result.imageData.data[(12 * width + 34) * 4]).toBe(248);
    expect(checked.result.imageData.data[(12 * width + 22) * 4]).toBe(20);
  });

  it("returns the residual dark-pixel bounding box inside the recheck band", () => {
    const source = sparseSource(10);
    const block = makeBlock({ x: 0, y: 0, w: 50, h: 50 }, 48);
    const checked = postEraseRecheck(source, sparseEraseResult(source), block, { x: 0, y: 0, w: 20, h: 20 });

    expect(checked.inkBBox).toEqual({ x: 3, y: 3, w: 16, h: 16 });
  });

  it("uses the absolute residual pixel threshold to trigger the residual plate path", () => {
    const source = sparseSource(10);
    const block = makeBlock({ x: 0, y: 0, w: 50, h: 50 }, 45);
    const checked = postEraseRecheck(source, sparseEraseResult(source), block, { x: 0, y: 0, w: 50, h: 50 });

    expect(checked.retried).toBe(true);
    expect(checked.skipped).toBe(true);
    expect(checked.postEraseResidual).toBeLessThan(2);
    expect(checked.postEraseResidualPixels).toBe(10);
  });

  it("keeps three sparse residual pixels on the clean fast path", () => {
    const source = sparseSource(3);
    const block = makeBlock({ x: 0, y: 0, w: 50, h: 50 }, 46);
    const checked = postEraseRecheck(source, sparseEraseResult(source), block, { x: 0, y: 0, w: 50, h: 50 });

    expect(checked.retried).toBe(false);
    expect(checked.skipped).toBe(false);
    expect(checked.postEraseResidualPixels).toBe(3);
  });

  it("reports the exact residual pixel count alongside the percentage", () => {
    const source = sparseSource(3);
    const block = makeBlock({ x: 0, y: 0, w: 50, h: 50 }, 47);
    const checked = postEraseRecheck(source, sparseEraseResult(source), block, { x: 0, y: 0, w: 50, h: 50 });

    expect(checked.postEraseResidualPixels).toBe(3);
    expect(checked.postEraseResidual).toBeCloseTo(3 / (52 * 52) * 100, 8);
  });

  it("marks erase-residual and suppresses drawing when the second pass cannot clear texture", () => {
    const width = 40, height = 30;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4;
      const value = (x + y) % 2 ? 30 : 80;
      data[offset] = value; data[offset + 1] = value; data[offset + 2] = value; data[offset + 3] = 255;
    }
    const source: ImageDataLike = { width, height, data };
    const block = makeBlock({ x: 12, y: 10, w: 14, h: 10 }, 42);
    const erased = eraseBlocks(source, [block]);
    const checked = postEraseRecheck(source, erased, block, { x: 12, y: 10, w: 14, h: 10 });

    expect(checked.retried).toBe(true);
    expect(checked.postEraseResidual).toBeGreaterThan(5);
    expect(checked.skipped).toBe(true);
    expect(checked.result.skippedBlocks).toContainEqual({ blockId: 42, reason: "erase-residual" });
  });

  it("returns a residual plate up to 1.6 times the block area", () => {
    expect(getEraseResidualPlateRect({ x: 11, y: 14, w: 8, h: 2 }, { x: 10, y: 10, w: 10, h: 10 })).toEqual({ x: 7, y: 10, w: 16, h: 10 });
  });

  it("expands a residual plate to cover ink wider than the text rect and clamps it to the page", () => {
    expect(getEraseResidualPlateRect(
      { x: 40, y: 40, w: 10, h: 10 },
      { x: 20, y: 20, w: 50, h: 40 },
      { x: 35, y: 36, w: 20, h: 15 },
      { width: 60, height: 60 }
    )).toEqual({ x: 29, y: 30, w: 31, h: 27 });
  });

  it("falls back to textRect plus four pixels when the ink-aware plate exceeds the area cap", () => {
    expect(getEraseResidualPlateRect(
      { x: 11, y: 14, w: 8, h: 2 },
      { x: 10, y: 10, w: 10, h: 10 },
      { x: 0, y: 0, w: 40, h: 30 },
      { width: 80, height: 80 }
    )).toEqual({ x: 7, y: 10, w: 16, h: 10 });
  });

  it("clips distant ink to the six-pixel margin and keeps exactly half the plate", () => {
    const block = { x: 100, y: 100, w: 100, h: 100 };
    const text = { x: 140, y: 140, w: 10, h: 10 };
    expect(getEraseResidualPlateRect(text, block, { ...text, x: 38 })).toEqual({ x: 94, y: 134, w: 62, h: 22 });
    expect(getEraseResidualPlateRect(text, block, { ...text, x: 37 })).toBeUndefined();
  });

  it("preserves the padded union for ink inside the block", () => {
    expect(getEraseResidualPlateRect(
      { x: 120, y: 130, w: 20, h: 20 },
      { x: 100, y: 100, w: 100, h: 100 },
      { x: 110, y: 140, w: 20, h: 20 }
    )).toEqual({ x: 104, y: 124, w: 42, h: 42 });
  });

  it("draws residual plates fully opaque by default", () => {
    const pixels = new Uint8ClampedArray(4 * 4 * 4).fill(255);
    drawErasePlate(pixels, 4, 4, { x: 1, y: 1, w: 2, h: 2 }, [20, 30, 40]);
    const offset = (2 * 4 + 2) * 4;
    expect(Array.from(pixels.slice(offset, offset + 4))).toEqual([20, 30, 40, 255]);
  });

  it("rejects a residual plate beyond 1.6 times the block area", () => {
    expect(getEraseResidualPlateRect({ x: 11, y: 14, w: 9, h: 2 }, { x: 10, y: 10, w: 10, h: 10 })).toBeUndefined();
  });

  it("returns a plate when the text rect equals the block rect", () => {
    expect(getEraseResidualPlateRect({ x: 10, y: 10, w: 40, h: 30 }, { x: 10, y: 10, w: 40, h: 30 })).toEqual({ x: 6, y: 6, w: 48, h: 38 });
  });

  it("keeps a clean block on the normal path without a residual plate", () => {
    const source = fixture();
    const block = makeBlock({ x: 16, y: 28, w: 30, h: 14 }, 44);
    const checked = postEraseRecheck(source, eraseBlocks(source, [block]), block, block.rect);
    expect(checked.skipped).toBe(false);
  });

  it("keeps a normal bubble on the fast path when the text rect is already clean", () => {
    const source = fixture();
    const block = makeBlock({ x: 16, y: 28, w: 30, h: 14 }, 43);
    const erased = eraseBlocks(source, [block]);
    const checked = postEraseRecheck(source, erased, block, { x: 16, y: 28, w: 30, h: 14 });

    expect(checked.retried).toBe(false);
    expect(checked.postEraseResidual).toBeLessThanOrEqual(2);
    expect(checked.skipped).toBe(false);
  });

  it("skips only extreme coverage above 85 percent", () => {
    const half: ImageDataLike = { width: 10, height: 10, data: new Uint8ClampedArray(10 * 10 * 4) };
    for (let i = 0; i < 100; i++) {
      half.data[i * 4] = i < 90 ? 10 : 240;
      half.data[i * 4 + 1] = i < 90 ? 10 : 240;
      half.data[i * 4 + 2] = i < 90 ? 10 : 240;
      half.data[i * 4 + 3] = 255;
    }
    const result = eraseBlock(half, makeBlock({ x: 0, y: 0, w: 10, h: 10 }, 3), { openingSize: 3 });
    expect(result.maskCoveragePct).toBeGreaterThan(85);
    expect(result.skippedReason).toBe("mask-coverage-high");
  });

  it("erases a flat sparse group while preserving a thin line-art border", () => {
    const source: ImageDataLike = { width: 100, height: 100, data: new Uint8ClampedArray(100 * 100 * 4) };
    for (let i = 0; i < 10000; i++) {
      source.data[i * 4] = 240;
      source.data[i * 4 + 1] = 240;
      source.data[i * 4 + 2] = 240;
      source.data[i * 4 + 3] = 255;
    }
    for (const y of [20, 21]) for (let x = 10; x < 90; x++) {
      const i = (y * 100 + x) * 4;
      source.data[i] = 10;
      source.data[i + 1] = 10;
      source.data[i + 2] = 10;
    }
    for (const y of [55, 56, 57]) for (let x = 38; x < 62; x++) {
      const i = (y * 100 + x) * 4;
      source.data[i] = 10;
      source.data[i + 1] = 10;
      source.data[i + 2] = 10;
    }
    const large = makeBlock({ x: 10, y: 10, w: 80, h: 80 }, 4);
    const result = eraseBlocks(source, [large], {}, { x: 10, y: 10, w: 80, h: 80 });
    expect(result.skippedBlocks).toEqual([]);
    expect(result.changedPx).toBeGreaterThan(0);
    expect(result.imageData.data[(20 * source.width + 50) * 4]).toBe(10);
  });

  it("keeps the line-art guard for sparse ink on a non-flat region", () => {
    const source: ImageDataLike = { width: 100, height: 100, data: new Uint8ClampedArray(100 * 100 * 4) };
    for (let y = 0; y < 100; y++) for (let x = 0; x < 100; x++) {
      const value = x < 50 ? 170 : 245;
      const i = (y * 100 + x) * 4;
      source.data[i] = value;
      source.data[i + 1] = value;
      source.data[i + 2] = value;
      source.data[i + 3] = 255;
    }
    for (const y of [20, 21]) for (let x = 10; x < 90; x++) {
      const i = (y * 100 + x) * 4;
      source.data[i] = 10;
      source.data[i + 1] = 10;
      source.data[i + 2] = 10;
    }
    const large = makeBlock({ x: 10, y: 10, w: 80, h: 80 }, 5);
    const result = eraseBlocks(source, [large], {}, { x: 10, y: 10, w: 80, h: 80 });
    expect(result.skippedBlocks).toEqual([{ blockId: 5, reason: "line-art-guard:not-flat" }]);
    expect(result.changedPx).toBe(0);
  });

  it("allows sparse two-tone banner erasing while preserving a thin border", () => {
    const source: ImageDataLike = { width: 100, height: 100, data: new Uint8ClampedArray(100 * 100 * 4) };
    for (let i = 0; i < 10000; i++) {
      source.data[i * 4] = 8;
      source.data[i * 4 + 1] = 9;
      source.data[i * 4 + 2] = 10;
      source.data[i * 4 + 3] = 255;
    }
    for (let y = 45; y < 50; y++) for (let x = 25; x < 75; x++) {
      const i = (y * 100 + x) * 4;
      source.data[i] = 248;
      source.data[i + 1] = 248;
      source.data[i + 2] = 248;
    }
    for (let x = 10; x < 90; x++) {
      const i = (60 * 100 + x) * 4;
      source.data[i] = 70;
      source.data[i + 1] = 70;
      source.data[i + 2] = 70;
    }
    const result = eraseBlocks(source, [{ ...makeBlock({ x: 10, y: 10, w: 80, h: 80 }, 6), inverted: true }], { openingSize: 3 }, { x: 10, y: 10, w: 80, h: 80 });
    expect(result.skippedBlocks).toEqual([]);
    expect(result.imageData.data[(47 * source.width + 50) * 4]).toBe(8);
    expect(result.imageData.data[(60 * source.width + 50) * 4]).toBe(70);
  });

  it("rejects a two-tone candidate when a third colour exceeds five percent", () => {
    const source: ImageDataLike = { width: 100, height: 100, data: new Uint8ClampedArray(100 * 100 * 4) };
    for (let i = 0; i < 10000; i++) {
      source.data[i * 4] = 8;
      source.data[i * 4 + 1] = 9;
      source.data[i * 4 + 2] = 10;
      source.data[i * 4 + 3] = 255;
    }
    for (let y = 20; y < 24; y++) for (let x = 10; x < 90; x++) {
      const i = (y * 100 + x) * 4;
      source.data[i] = 248;
      source.data[i + 1] = 248;
      source.data[i + 2] = 248;
    }
    for (let y = 60; y < 80; y++) for (let x = 10; x < 90; x++) {
      const i = (y * 100 + x) * 4;
      source.data[i] = 180;
      source.data[i + 1] = 20;
      source.data[i + 2] = 20;
    }
    const pixels: Array<[number, number, number]> = [];
    for (let i = 0; i < 6400; i++) pixels.push(i < 5120 ? [8, 9, 10] : i < 5760 ? [200, 30, 30] : [248, 248, 248]);
    const result = analyzeFlatness(pixels, new Uint8Array(pixels.length), 80, 80);
    expect(result).toMatchObject({ flat: false, reason: "third-color" });
  });

  it("allows sparse white-background black-text two-tone erasing", () => {
    const source: ImageDataLike = { width: 100, height: 100, data: new Uint8ClampedArray(100 * 100 * 4) };
    for (let i = 0; i < 10000; i++) {
      source.data[i * 4] = 248;
      source.data[i * 4 + 1] = 248;
      source.data[i * 4 + 2] = 248;
      source.data[i * 4 + 3] = 255;
    }
    for (let y = 45; y < 50; y++) for (let x = 25; x < 75; x++) {
      const i = (y * 100 + x) * 4;
      source.data[i] = 8;
      source.data[i + 1] = 9;
      source.data[i + 2] = 10;
    }
    const result = eraseBlocks(source, [{ ...makeBlock({ x: 10, y: 10, w: 80, h: 80 }, 8), inverted: false }], { openingSize: 3 }, { x: 10, y: 10, w: 80, h: 80 });
    expect(result.skippedBlocks).toEqual([]);
    expect(result.imageData.data[(47 * source.width + 50) * 4]).toBe(248);
  });
});
