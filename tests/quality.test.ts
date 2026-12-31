import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { ImageDataLike } from "../src/detect/detect.js";
import type { TextBlock } from "../src/shared/contracts.js";
import { assessTextLikelihood, dialogueLayoutRect, enclosedDialogueRect, filterBackfillByLikelihood, filterTextBlocksByLikelihood, isIsolatedSmallFragment, isSignLikeGroup, refineBlockToInk, selectEmptyRetryBlocks } from "../src/render/quality.js";

const { PNG } = createRequire(import.meta.url)("pngjs") as { PNG: { sync: { read(data: Buffer): { width: number; height: number; data: Buffer } } } };

function lowTextFixture(name: string): ImageDataLike {
  const png = PNG.sync.read(readFileSync(new URL(`./fixtures/lowtext/${name}.png`, import.meta.url)));
  const scale = 4;
  const width = Math.floor(png.width / scale), height = Math.floor(png.height / scale);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const sum = [0, 0, 0];
    for (let yy = 0; yy < scale; yy++) for (let xx = 0; xx < scale; xx++) {
      const source = ((y * scale + yy) * png.width + x * scale + xx) * 4;
      sum[0] += png.data[source]; sum[1] += png.data[source + 1]; sum[2] += png.data[source + 2];
    }
    const target = (y * width + x) * 4;
    data[target] = sum[0] / 16; data[target + 1] = sum[1] / 16; data[target + 2] = sum[2] / 16; data[target + 3] = 255;
  }
  return { width, height, data };
}

function block(id: number, rect: { x: number; y: number; w: number; h: number }): TextBlock {
  return {
    id,
    rect,
    normalizedBox: [0, 0, 100, 100],
    orientation: "h",
    sourceText: "",
    sourceLines: [],
    strokeMask: { bounds: rect, encoding: "none", threshold: 130, dilationPx: 0 },
    foreground: "#202020",
    background: "#ffffff",
    confidence: 0.8,
    inverted: false,
    lineCount: 1,
    manual: false
  };
}

function rgba(width: number, height: number, fill: [number, number, number]): ImageDataLike {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = fill[0]; data[i * 4 + 1] = fill[1]; data[i * 4 + 2] = fill[2]; data[i * 4 + 3] = 255;
  }
  return { width, height, data };
}

function pixel(image: ImageDataLike, x: number, y: number, color: [number, number, number]): void {
  const offset = (y * image.width + x) * 4;
  image.data[offset] = color[0]; image.data[offset + 1] = color[1]; image.data[offset + 2] = color[2]; image.data[offset + 3] = 255;
}

it("recovers a clipped letter and punctuation only inside an unbroken white margin", () => {
  const image = rgba(850, 150, [255, 255, 255]);
  const box = { x: 106, y: 50, w: 49, h: 34 };
  for (let y = 53; y <= 80; y++) pixel(image, 96, y, [0, 0, 0]);
  for (let x = 96; x <= 110; x++) pixel(image, x, 80, [0, 0, 0]);
  for (let y = 82; y <= 85; y++) pixel(image, 142, y, [0, 0, 0]);
  const recovered = enclosedDialogueRect(image, box)!;
  expect(recovered.x).toBeLessThanOrEqual(96);
  expect(recovered.y + recovered.h).toBeGreaterThan(85);
  expect(box.x).toBe(106);
  // An outline running out of the search strip cannot be a clipped letter.
  for (let y = 0; y < image.height; y++) pixel(image, 96, y, [0, 0, 0]);
  expect(enclosedDialogueRect(image, box)).toBeUndefined();
  expect(enclosedDialogueRect(rgba(850, 150, [178, 178, 178]), box)).toBeUndefined();
});

it("does not bridge white space to a neighbouring mark or expand an empty box", () => {
  const image = rgba(850, 150, [255, 255, 255]);
  const box = { x: 100, y: 50, w: 52, h: 32 };
  expect(enclosedDialogueRect(image, box)).toBeUndefined();
  pixel(image, 100, 63, [0, 0, 0]);
  pixel(image, 95, 63, [0, 0, 0]);
  const recovered = enclosedDialogueRect(image, box);
  expect(recovered?.x ?? box.x).toBeGreaterThan(95);
});

it("uses blank bubble margins for small lettering without crossing ink or the page edge", () => {
  const image = rgba(850, 150, [255, 255, 255]);
  const box = { x: 100, y: 50, w: 36, h: 40 };
  const open = dialogueLayoutRect(image, box);
  expect(open.w).toBeGreaterThanOrEqual(52);
  expect(open.x + open.w / 2).toBe(118);
  expect(open.y + open.h / 2).toBe(70);
  pixel(image, 94, 63, [0, 0, 0]);
  const bound = dialogueLayoutRect(image, box);
  expect(bound.x).toBeGreaterThanOrEqual(97);
  expect(bound.w).toBeLessThan(open.w);
  expect(dialogueLayoutRect(image, { ...box, x: 0 }).x).toBe(0);
  expect(box).toEqual({ x: 100, y: 50, w: 36, h: 40 });
});

describe("text likelihood filter", () => {
  it.each([
    ["positive-26", true, true],
    // These two already pass the original filter; the provider/backfill skips them.
    ["negative-16", false, true],
    ["negative-9", false, true],
    ["negative-18", false, false]
  ])("classifies the %s crop", (name, inverted, expected) => {
    const image = lowTextFixture(name);
    const candidate = { ...block(0, { x: 0, y: 0, w: image.width, h: image.height }), inverted };
    expect(assessTextLikelihood(image, candidate).accepted).toBe(expected);
  });
  it("excludes an empty candidate while retaining a block with glyph strokes for backfill", () => {
    const image = rgba(100, 40, [248, 248, 248]);
    const empty = block(0, { x: 0, y: 0, w: 40, h: 30 });
    const text = block(1, { x: 50, y: 0, w: 40, h: 30 });
    for (let x = 55; x < 85; x += 5) for (let y = 8; y < 23; y++) pixel(image, x, y, [20, 20, 20]);
    expect(filterBackfillByLikelihood(image, [empty, text])).toEqual({ blocks: [text], skipped: [0] });
  });
  it("keeps a compact uniform bubble with repeated glyph strokes", () => {
    const image = rgba(80, 40, [248, 248, 248]);
    const candidate = block(0, { x: 8, y: 8, w: 36, h: 18 });
    for (let x = 12; x < 40; x += 5) for (let y = 12; y < 21; y++) pixel(image, x, y, [20, 20, 20]);

    expect(assessTextLikelihood(image, candidate).accepted).toBe(true);
    expect(filterTextBlocksByLikelihood(image, [candidate]).blocks).toHaveLength(1);
  });

  it("rejects sparse compact marks on a busy face-like background", () => {
    const image = rgba(80, 40, [210, 210, 210]);
    const candidate = block(1, { x: 8, y: 8, w: 24, h: 16 });
    for (let y = 8; y < 24; y++) for (let x = 8; x < 32; x++) {
      const shade = (x * 17 + y * 31) % 80 + 120;
      pixel(image, x, y, [shade, shade, shade]);
    }
    pixel(image, 16, 14, [20, 20, 20]);
    pixel(image, 24, 18, [20, 20, 20]);

    const assessment = assessTextLikelihood(image, candidate);
    expect(assessment.accepted).toBe(false);
    expect(assessment.reason).toBe("low-text-likelihood");
    expect(filterTextBlocksByLikelihood(image, [candidate]).skipped).toEqual([{ blockId: 1, reason: "low-text-likelihood" }]);
  });
  it("shrinks an inflated block rect onto its ink cluster", () => {
    const image = rgba(40, 40, [250, 250, 250]);
    for (let y = 18; y < 26; y++) for (let x = 12; x < 30; x++) pixel(image, x, y, [20, 20, 20]);
    const inflated = block(2, { x: 0, y: 0, w: 40, h: 40 });
    const refined = refineBlockToInk(image, inflated);
    expect(refined.rect.w).toBeLessThan(26);
    expect(refined.rect.h).toBeLessThan(16);
    expect(refined.rect.y).toBeGreaterThanOrEqual(14);
  });

  it("selects empty provider blocks with enough ink and text likelihood for retry", () => {
    const image = rgba(100, 40, [248, 248, 248]);
    const eligible = block(7, { x: 5, y: 5, w: 40, h: 25 });
    const sparse = block(8, { x: 55, y: 5, w: 40, h: 25 });
    for (let x = 10; x < 40; x += 4) for (let y = 10; y < 25; y++) pixel(image, x, y, [20, 20, 20]);
    pixel(image, 60, 10, [20, 20, 20]);

    expect(selectEmptyRetryBlocks(image, [eligible, sparse], [7, 8]).map((item) => item.id)).toEqual([7]);
  });

  it("classifies an all-caps multi-word tall block as a centered sign", () => {
    expect(isSignLikeGroup("THE HOURAI FAMILY MANOR", { x: 0, y: 0, w: 75, h: 88 })).toBe(true);
    expect(isSignLikeGroup("The Hourai Family Manor", { x: 0, y: 0, w: 75, h: 88 })).toBe(false);
    expect(isSignLikeGroup("SINGLE", { x: 0, y: 0, w: 75, h: 88 })).toBe(false);
  });

  it("suppresses an isolated short non-CJK detector fragment but keeps one beside a larger neighbour", () => {
    const tiny = { ...block(3, { x: 10, y: 10, w: 12, h: 12 }), sourceText: "A!" };
    const large = { ...block(4, { x: 28, y: 10, w: 80, h: 12 }), sourceText: "March 2027" };

    expect(isIsolatedSmallFragment(tiny, [tiny])).toBe(true);
    expect(isIsolatedSmallFragment(tiny, [tiny, large])).toBe(false);
    expect(isIsolatedSmallFragment({ ...tiny, sourceText: "月" }, [{ ...tiny, sourceText: "月" }])).toBe(false);
  });
});
