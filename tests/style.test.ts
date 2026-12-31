import { describe, expect, it } from "vitest";
import { analyzeStyle, mergeStyle } from "../src/style/analyze.js";
import type { ImageDataLike } from "../src/detect/detect.js";
import type { TextBlock } from "../src/shared/contracts.js";

function raster(width: number, height: number, color: [number, number, number]): ImageDataLike {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) { data[i * 4] = color[0]; data[i * 4 + 1] = color[1]; data[i * 4 + 2] = color[2]; data[i * 4 + 3] = 255; }
  return { data, width, height };
}

function block(rect: { x: number; y: number; w: number; h: number }, orientation: "h" | "v" = "h", inverted = false): TextBlock {
  return { id: 0, rect, normalizedBox: [0, 0, 1000, 1000], orientation, sourceText: "原文", sourceLines: ["原文"], strokeMask: { bounds: rect, encoding: "none", threshold: inverted ? 205 : 130, dilationPx: 0 }, foreground: inverted ? "#ffffff" : "#202020", background: inverted ? "#202020" : "#f0f0f0", confidence: 1, inverted, lineCount: orientation === "v" ? 3 : 1, manual: false };
}

describe("style analysis", () => {
  it("samples paper and ink colors on a white background", () => {
    const image = raster(80, 50, [238, 232, 220]);
    for (let y = 15; y < 30; y++) for (let x = 25; x < 55; x++) { const i = (y * image.width + x) * 4; image.data[i] = 28; image.data[i + 1] = 30; image.data[i + 2] = 34; }
    const style = analyzeStyle(image, block({ x: 20, y: 10, w: 40, h: 25 }));
    expect(style.fill).toBe("#eee8dc");
    expect(style.color).toBe("#1c1e22");
    expect(style.orientation).toBe("h");
    expect(style.weight).toBeGreaterThanOrEqual(400);
  });

  it("keeps inferred text legible with a minimum size and contrast", () => {
    const image = raster(80, 50, [248, 248, 248]);
    const analyzed = analyzeStyle(image, block({ x: 20, y: 10, w: 40, h: 10 }));
    const style = mergeStyle(analyzed, {
      ...analyzed,
      fontSize: 8,
      color: "#767676",
      fill: "#f8f8f8",
      inferred: false
    });
    const luminance = (hex: string): number => {
      const values = [0, 2, 4].map((offset) => Number.parseInt(hex.slice(1 + offset, 3 + offset), 16) / 255);
      return values.map((value) => value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4).reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
    };
    const contrast = (luminance(style.fill as string) + 0.05) / (luminance(style.color) + 0.05);
    expect(style.fontSize).toBeGreaterThanOrEqual(10);
    expect(contrast).toBeGreaterThanOrEqual(4.5);
  });

  it("detects inverted light ink on a dark background", () => {
    const image = raster(60, 40, [28, 30, 34]);
    for (let y = 12; y < 24; y++) for (let x = 20; x < 40; x++) { const i = (y * image.width + x) * 4; image.data[i] = 235; image.data[i + 1] = 238; image.data[i + 2] = 240; }
    const style = analyzeStyle(image, block({ x: 15, y: 8, w: 30, h: 22 }, "h", true));
    expect(style.fill).toBe("#1c1e22");
    expect(style.color).toBe("#ebeef0");
  });

  it("keeps a narrow unknown-orientation block horizontal unless it is clearly vertical", () => {
    const image = raster(80, 100, [248, 248, 248]);
    const narrow = { ...block({ x: 20, y: 10, w: 40, h: 60 }), orientation: "unknown" as const };
    const style = analyzeStyle(image, narrow);

    expect(style.orientation).toBe("h");
  });

  it("detects a contrasting outline and preserves vertical direction", () => {
    const image = raster(80, 80, [245, 245, 245]);
    for (let y = 15; y < 45; y++) for (let x = 33; x < 47; x++) {
      const i = (y * image.width + x) * 4;
      const edge = x === 33 || x === 46 || y === 15 || y === 44;
      image.data[i] = edge ? 30 : 12; image.data[i + 1] = edge ? 110 : 12; image.data[i + 2] = edge ? 220 : 12;
    }
    const style = analyzeStyle(image, block({ x: 25, y: 8, w: 30, h: 50 }, "v"));
    expect(style.orientation).toBe("v");
    expect(style.outline).toBeGreaterThan(0);
    expect(style.outlineColor).toMatch(/^#/);
    expect(style.lineCount).toBe(3);
  });
});
