import { describe, expect, it } from "vitest";
import { detectBlocks, type ImageDataLike } from "../src/detect/detect.js";

function fixture(kind: "white" | "black" | "dots", width = 320, height = 240): ImageDataLike {
  const background = kind === "black" ? 20 : 245;
  const foreground = kind === "black" ? 235 : 20;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) { data[i * 4] = background; data[i * 4 + 1] = background; data[i * 4 + 2] = background; data[i * 4 + 3] = 255; }
  const rect = (x0: number, y0: number, x1: number, y1: number, value = foreground) => { for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const i = (y * width + x) * 4; data[i] = value; data[i + 1] = value; data[i + 2] = value; } };
  for (const y of [40, 84]) for (const x of [70, 92, 114]) rect(x, y, x + 10, y + 20);
  if (kind === "dots") { for (let y = 24; y < 156; y += 8) for (let x = 48; x < 160; x += 8) rect(x, y, x + 2, y + 2); rect(40, 28, 176, 31); rect(40, 28, 43, 156); }
  return { data, width, height };
}

describe("detectBlocks", () => {
  it("detects a white-background black-text block", () => {
    const result = detectBlocks(fixture("white"));
    expect(result.blocks).toHaveLength(1);
    expect(result.blocks[0].inverted).toBe(false);
    expect(result.blocks[0].rect).toMatchObject({ x: 70, y: 40, w: 54, h: 64 });
  });

  it("detects an inverted black-background block", () => {
    const result = detectBlocks(fixture("black"));
    expect(result.blocks).toHaveLength(1);
    expect(result.blocks[0].inverted).toBe(true);
  });

  it("keeps the text block when a bubble line and halftone dots surround it", () => {
    const result = detectBlocks(fixture("dots"));
    expect(result.blocks.length).toBeGreaterThanOrEqual(1);
    expect(result.blocks.some((block) => !block.inverted && block.rect.w >= 40)).toBe(true);
  });

  it("converts downsampled detections back to natural pixels", () => {
    const result = detectBlocks(fixture("white"), { scale: 0.5 });
    expect(result.scale).toBe(0.5);
    expect(result.blocks[0].rect.x).toBe(70);
    expect(result.blocks[0].rect.y).toBe(40);
  });

  it("keeps the 784x1145 detection smoke test under the 2x target", () => {
    const started = performance.now();
    const result = detectBlocks(fixture("white", 784, 1145));
    const elapsed = performance.now() - started;
    expect(result.blocks.length).toBeGreaterThanOrEqual(1);
    expect(result.ms).toBeLessThan(300);
    expect(elapsed).toBeLessThan(300);
  });

  it("fails with DETECT_TIMEOUT when the detection budget is exhausted", () => {
    expect(() => detectBlocks(fixture("white"), { timeoutMs: 0 })).toThrow("DETECT_TIMEOUT");
  });
});
