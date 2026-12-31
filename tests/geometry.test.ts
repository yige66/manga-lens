import { describe, expect, it } from "vitest";
import { createImageGeometry, mapImageBox, normalizedBox, rasterSize, rectFromNormalizedBox } from "../src/content/geometry.js";

describe("geometry", () => {
  const natural = { width: 400, height: 200 };

  it.each([
    ["fill", { x: 0, y: 0, w: 300, h: 300 }],
    ["contain", { x: 0, y: 75, w: 300, h: 150 }],
    ["cover", { x: -150, y: 0, w: 600, h: 300 }],
    ["none", { x: -50, y: 50, w: 400, h: 200 }]
  ] as const)("maps object-fit %s to the expected rendered image", (fit, rendered) => {
    const geometry = createImageGeometry({ borderBox: { x: 10, y: 20, w: 300, h: 300 }, natural, objectFit: fit, objectPosition: { x: 0.5, y: 0.5 } });
    expect(geometry.renderedRect).toEqual({ x: 10 + rendered.x, y: 20 + rendered.y, w: rendered.w, h: rendered.h });
    const source = { x: 40, y: 30, w: 120, h: 80 };
    const roundTrip = mapImageBox(mapImageBox(source, geometry, "natural-to-display"), geometry, "display-to-natural");
    expect(roundTrip.x).toBeCloseTo(source.x, 8);
    expect(roundTrip.y).toBeCloseTo(source.y, 8);
    expect(roundTrip.w).toBeCloseTo(source.w, 8);
    expect(roundTrip.h).toBeCloseTo(source.h, 8);
  });

  it("accounts for padding and border before mapping pixels", () => {
    const geometry = createImageGeometry({ borderBox: { x: 0, y: 0, w: 440, h: 240 }, natural: { width: 400, height: 200 }, padding: { top: 10, right: 20, bottom: 10, left: 20 }, border: { top: 2, right: 3, bottom: 4, left: 5 }, objectFit: "fill" });
    expect(geometry.contentRect).toEqual({ x: 25, y: 12, w: 392, h: 214 });
    expect(mapImageBox({ x: 0, y: 0, w: 400, h: 200 }, geometry, "natural-to-display")).toEqual({ x: 25, y: 12, w: 392, h: 214 });
  });

  it("round trips normalized integer pixel boxes", () => {
    const rect = { x: 17, y: 23, w: 101, h: 67 };
    const box = normalizedBox(rect, { width: 400, height: 300 });
    const roundTrip = rectFromNormalizedBox(box, { width: 400, height: 300 });
    expect(roundTrip.x).toBeCloseTo(rect.x, 0);
    expect(roundTrip.y).toBeCloseTo(rect.y, 0);
    expect(roundTrip.w).toBeCloseTo(rect.w, 0);
    expect(roundTrip.h).toBeCloseTo(rect.h, 0);
  });

  it("limits raster size by DPR, maximum edge and total pixels", () => {
    expect(rasterSize({ width: 8000, height: 2000 }, 2)).toEqual({ width: 4096, height: 1024, scale: 0.512 });
  });
});
