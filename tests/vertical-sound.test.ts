import { describe, expect, it } from "vitest";
import { locateVerticalSound } from "../src/render/vertical-sound.js";

/** Five slanted, separate letter outlines beside a badly shifted model box. */
function page() {
  const width = 300, height = 240;
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  const ink = (x: number, y: number) => data.fill(0, (y * width + x) * 4, (y * width + x) * 4 + 3);
  const column = (left: number) => {
    for (let i = 0; i < 5; i++) {
      const top = 50 + i * 19, x = left + i * 4;
      for (let a = 0; a < 9; a++) for (let b = 0; b < 16; b++) {
        if (a <= 1 || a >= 7 || b === 0 || b === 15) ink(x + a, top + b);
      }
    }
  };
  return { image: { data, width, height }, column, ink };
}

describe("vertical sound recovery", () => {
  const shifted = { x: 141, y: 30, w: 28, h: 160 };
  const correct = { x: 68, y: 48, w: 29, h: 96 };

  it("recovers the complete column after a one-letter OCR omission, preserving a correct box", () => {
    const { image, column, ink } = page();
    column(70);
    for (let y = 40; y < 190; y++) ink(148 + Math.round(10 * Math.sin(y / 20)), y);
    expect(locateVerticalSound(image, shifted, "ZIII", [])).toEqual(correct);
    expect(locateVerticalSound(image, correct, "ZIIII", [])).toEqual(correct);
  });

  it("leaves a neighbour, a horizontal caption and an empty image alone", () => {
    const { image, column } = page();
    expect(locateVerticalSound(image, shifted, "THUD", [])).toBeUndefined();
    column(70);
    expect(locateVerticalSound(image, shifted, "THUD", [correct])).toBeUndefined();
    expect(locateVerticalSound(image, shifted, "AN ORDER", [])).toBeUndefined();
    expect(locateVerticalSound(image, { ...shifted, h: 20 }, "THUD", [])).toBeUndefined();
  });

  it("does not cross panel rules or guess between equally plausible columns", () => {
    const { image, column, ink } = page();
    column(70);
    column(215);
    expect(locateVerticalSound(image, shifted, "THUD", [])).toBeUndefined();
    for (let y = 0; y < image.height; y++) ink(110, y);
    expect(locateVerticalSound(image, shifted, "THUD", [{ ...correct, x: 213 }])).toBeUndefined();
  });
});
