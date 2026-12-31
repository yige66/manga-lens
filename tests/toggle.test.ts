import { describe, expect, it } from "vitest";
import { LayeredRasterOverlay } from "../src/render/overlay.js";

function source(): { data: Uint8ClampedArray; width: number; height: number } {
  const data = new Uint8ClampedArray(4 * 4 * 4);
  for (let i = 0; i < 16; i++) { data[i * 4] = 240; data[i * 4 + 1] = 230; data[i * 4 + 2] = 220; data[i * 4 + 3] = 255; }
  return { data, width: 4, height: 4 };
}

describe("render toggle", () => {
  it("restores the immutable source byte-for-byte when layers are hidden", () => {
    const original = source();
    const overlay = new LayeredRasterOverlay(original);
    overlay.setErasePixel(1, 1, [255, 255, 255, 255]);
    overlay.setTextPixel(2, 2, [20, 30, 40, 255]);
    expect(overlay.snapshot(true).some((value, index) => value !== original.data[index])).toBe(true);
    overlay.setVisible(false);
    expect([...overlay.snapshot()]).toEqual([...original.data]);
    expect(overlay.metrics().togglePixelDiff).toBe(0);
  });
});
