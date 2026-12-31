import { describe, expect, it } from "vitest";
import { eraseBlock } from "../src/render/erase.js";
import type { ImageDataLike } from "../src/detect/detect.js";
import type { TextBlock } from "../src/shared/contracts.js";

function oversizedHeadsFixture(): ImageDataLike {
  const width = 120, height = 90;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) { data[i * 4] = 245; data[i * 4 + 1] = 245; data[i * 4 + 2] = 245; data[i * 4 + 3] = 255; }
  const paint = (x: number, y: number, value = 20) => { const offset = (y * width + x) * 4; data[offset] = value; data[offset + 1] = value; data[offset + 2] = value; };
  for (let y = 8; y < 67; y++) for (let x = 70; x < 96; x++) paint(x, y);
  for (const y of [70, 80]) for (const x of [20, 31, 42, 53]) for (let yy = y; yy < y + 6; yy++) for (let xx = x; xx < x + 4; xx++) paint(xx, yy);
  return { width, height, data };
}
function oversizedBlock(): TextBlock {
  const rect = { x: 10, y: 5, w: 100, h: 82 };
  return { id: 9, rect, normalizedBox: [83, 56, 833, 911], orientation: "h", sourceText: "HEADS.", sourceLines: ["HEADS."], strokeMask: { bounds: rect, encoding: "none", threshold: 130, dilationPx: 0 }, foreground: "#141414", background: "#f5f5f5", confidence: 0.9, inverted: false, lineCount: 20, manual: false };
}
describe("oversized merged text candidates", () => {
  it("erases selected text rows while preserving face or panel ink in the same block", () => {
    const source = oversizedHeadsFixture();
    const result = eraseBlock(source, oversizedBlock(), { openingSize: 3, dilationPx: 0 });
    expect(result.skippedReason).toBeUndefined();
    expect(result.changedPx).toBeGreaterThan(0);
    expect(result.outsideChangedPx).toBe(0);
    expect(result.imageData.data[(20 * source.width + 80) * 4]).toBe(20);
    expect(result.imageData.data[(72 * source.width + 21) * 4]).toBe(245);
    expect(result.imageData.data[(82 * source.width + 54) * 4]).toBe(245);
  });
});
