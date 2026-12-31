import { expect, it, vi } from "vitest";
import { filterDetectedBlocks } from "../src/content/detection-stages.js";
import { detectBlocks } from "../src/detect/detect.js";
import { isArtBlock, selectEmptyRetryBlocks } from "../src/render/quality.js";

function bubble(kind: "missed" | "empty" | "detected", brightness = 1) {
  const width = 180, height = 200;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const radiusSquared = ((x - 89.5) / 60) ** 2 + ((y - 99.5) / 75) ** 2;
    const hatch = radiusSquared > 1.1 && (x + y) % 6 === 0;
    const p = (y * width + x) * 4;
    data.fill(radiusSquared <= 1 ? brightness * 255 : hatch ? 255 : 20, p, p + 3);
    data[p + 3] = 255;
  }
  // Joined letters make each row a single component, missed by the line pass.
  if (kind !== "empty") for (const top of [62, 91, 120]) {
    for (let y = top; y < top + 16; y++) for (let x = 54; x < 126; x++) {
      if ((x - 54) % 12 >= 3 && !(kind === "missed" && y === top)) continue;
      const p = (y * width + x) * 4;
      data.fill(0, p, p + 3);
    }
  }
  return detectPage(width, height, data);
}

function detectPage(width: number, height: number, data: Uint8ClampedArray) {
  const imageData = { width, height, data, colorSpace: "srgb" } as ImageData;
  const dataset: Record<string, string> = {};
  vi.stubGlobal("document", { documentElement: { dataset } });
  try {
    const result = detectBlocks(imageData);
    const { providerBlocks } = filterDetectedBlocks({ imageData, source: "canvas" }, result.blocks, result);
    return { blocks: result.blocks, providerBlocks, stats: JSON.parse(dataset.mlDetect), snapshot: dataset.mlBubble };
  } finally {
    vi.unstubAllGlobals();
  }
}

function projectedBubble(width: number, height: number, bodyWidth: number, rows: number[]) {
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const outside = y !== 0 && x >= bodyWidth;
    const ink = x >= 10 && x < 20 && rows.some((h, i) => y >= 6 + i * 12 && y < 6 + i * 12 + h);
    const p = (y * width + x) * 4;
    if (outside || ink) data.fill(0, p, p + 3);
  }
  return JSON.parse(detectPage(width, height, data).snapshot);
}

it("accepts two ink bands at 0.3 fill", () => {
  // A 30x100 body plus a 70px extension minus 70 ink pixels.
  const result = projectedBubble(100, 100, 30, [3, 4]);
  expect(result.top[0]).toMatchObject({ area: 3000, fill: 0.3, accepted: true, lines: 2 });
  expect(result.accepted).toBe(1);
});

it("reports a blank white component as noTextLines", () => {
  const result = projectedBubble(80, 45, 80, []);
  expect(result.accepted).toBe(0);
  expect(result.topRejected).toEqual([{ area: 3600, w: 80, h: 45, fill: 1, darkRatio: 0, lines: 0, reason: "noTextLines" }]);
});

it("accepts a 3500px bright component with three ink bands below 3% dark", () => {
  const result = projectedBubble(80, 45, 80, [3, 3, 4]);
  expect(result.top[0]).toMatchObject({ area: 3500, accepted: true, lines: 3 });
  expect(result.accepted).toBe(1);
});

it("accepts a 0.75-bright ellipse and reports its ink ratio", () => {
  const { blocks, stats, snapshot } = bubble("missed", 0.75);
  expect(stats.bubbleAccepted).toBe(1);
  expect(snapshot.length).toBeLessThanOrEqual(4000);
  const diagnostics = JSON.parse(snapshot);
  expect(diagnostics.accepted).toBe(1);
  expect(diagnostics.top[0]).toMatchObject({ w: 120, h: 150, darkRatio: blocks[0].textLikelihood, accepted: true, reason: null });
});

it("rejects a 500px bright patch by area and ranks only the five largest components", () => {
  const data = new Uint8ClampedArray(40 * 40 * 4).fill(255);
  for (let y = 0; y < 40; y++) for (let x = 0; x < 40; x++) {
    const bright = y < 10 ? y % 2 === 0 && x <= y / 2 : y >= 20 && x < 25;
    const p = (y * 40 + x) * 4;
    if (!bright) data.fill(0, p, p + 3);
  }
  const { snapshot } = detectPage(40, 40, data);
  const diagnostics = JSON.parse(snapshot);
  expect(diagnostics).toMatchObject({ brightComponents: 6, accepted: 0 });
  expect(diagnostics.top.map(({ area }: { area: number }) => area)).toEqual([500, 5, 4, 3, 2]);
  expect(diagnostics.top[0]).toMatchObject({ w: 25, h: 20, fill: 1, darkRatio: 0, accepted: false, reason: "area" });
});

it("reports overlap when an existing block covers the bubble text", () => {
  const diagnostics = JSON.parse(bubble("detected").snapshot);
  expect(diagnostics.accepted).toBe(0);
  expect(diagnostics.top[0]).toMatchObject({ accepted: false, reason: "overlap" });
});

it("appends a missed white dialogue bubble and retains it for translation", () => {
  const { blocks, providerBlocks, stats } = bubble("missed");
  expect(blocks).toHaveLength(1);
  expect(blocks[0]).toMatchObject({ id: 0, rect: { x: 30, y: 25, w: 120, h: 150 } });
  // Each joined row has a 72px top bar and six 3x15 stems.
  expect(blocks[0].textLikelihood).toBe(3 * (72 + 6 * 3 * 15) / 14128);
  expect(stats).toMatchObject({ bubbleCandidates: 1, bubbleAccepted: 1 });
  expect(providerBlocks).toHaveLength(1);
});

function artFixture(darkColumns = 35) {
  const width = 100, height = 40;
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let y = 0; y < height; y++) for (let x = 0; x < darkColumns; x++) {
    const offset = (y * width + x) * 4;
    data.fill(0, offset, offset + 3);
  }
  return { width, height, data } as ImageData;
}

it("exempts a detected bubble with 35% dark pixels from the art guard", () => {
  const [block] = bubble("missed").blocks;
  expect(block.source).toBe("bubble");
  expect(isArtBlock(artFixture(), { ...block, rect: { x: 0, y: 0, w: 100, h: 40 } })).toBe(false);
});

it("still rejects an ordinary block with 35% dark pixels", () => {
  const [block] = bubble("detected").blocks;
  expect(isArtBlock(artFixture(), { ...block, rect: { x: 0, y: 0, w: 100, h: 40 } })).toBe(true);
});

it("keeps a sparse bubble separate in the provider list and eligible for an empty retry", () => {
  const imageData = artFixture(0);
  const rect = { x: 40, y: 0, w: 40, h: 22 };
  const recovered = { ...bubble("missed").blocks[0], id: 28, rect, layoutRect: rect, textLikelihood: 0.03 };
  const left = { ...rect, x: 0, w: 36 };
  const ordinary = { ...bubble("detected").blocks[0], rect: left, layoutRect: left };
  const { providerBlocks } = filterDetectedBlocks({ imageData, source: "canvas" }, [ordinary, recovered]);
  expect(providerBlocks.map(block => block.id)).toEqual([28]);
  expect(selectEmptyRetryBlocks(imageData, providerBlocks, [28])).toEqual(providerBlocks);
});

it("does not count the dark corners outside an empty white ellipse as text", () => {
  const { blocks, stats } = bubble("empty");
  expect(blocks).toHaveLength(0);
  expect(stats).toMatchObject({ bubbleCandidates: 1, bubbleAccepted: 0 });
});

it("keeps the existing text block instead of duplicating its enclosing bubble", () => {
  const { blocks, stats } = bubble("detected");
  expect(blocks).toHaveLength(1);
  expect(blocks[0].rect).toEqual({ x: 54, y: 62, w: 63, h: 74 });
  expect(stats).toMatchObject({ bubbleCandidates: 1, bubbleAccepted: 0 });
});

it("reports four detected text blocks and replaces the snapshot at the first empty stage", () => {
  const dataset: Record<string, string> = {};
  vi.stubGlobal("document", { documentElement: { dataset } });
  try {
    const width = 400, height = 300;
    const data = new Uint8ClampedArray(width * height * 4).fill(255);
    const imageData = { width, height, data, colorSpace: "srgb" } as ImageData;
    for (const top of [40, 210]) for (const left of [30, 270]) {
      for (const offset of [0, 22, 44]) for (let y = top; y < top + 20; y++) {
        for (let x = left + offset; x < left + offset + 10; x++) {
          const p = (y * width + x) * 4;
          data.fill(0, p, p + 3);
        }
      }
    }
    const result = filterDetectedBlocks({ imageData, source: "fetch" }, detectBlocks(imageData).blocks);
    expect(result.providerBlocks).toHaveLength(4);
    expect(dataset.mlDetect).toBeDefined();
    expect(dataset.mlDetect.length).toBeLessThanOrEqual(4000);
    expect(JSON.parse(dataset.mlDetect)).toMatchObject({
      w: 400, h: 300, avgLuma: 249.9, darkPct: 2, source: "fetch",
      candidates: 4, afterTextFilter: 4, afterMerge: 4, afterQuality: 4, afterArt: 4, final: 4,
      stage: null, reason: null
    });
    // A second row of solid glyphs makes each block dense enough for the art guard.
    for (const top of [40, 210]) {
      data.copyWithin((top + 44) * width * 4, top * width * 4, (top + 20) * width * 4);
    }
    filterDetectedBlocks({ imageData, source: "fetch" }, detectBlocks(imageData).blocks);
    expect(JSON.parse(dataset.mlDetect)).toMatchObject({
      afterMerge: 4, afterArt: 0, afterQuality: 0, final: 0, stage: "afterArt", reason: "line-art-guard:art"
    });

    data.fill(255);
    filterDetectedBlocks({ imageData, source: "canvas" }, detectBlocks(imageData).blocks);
    expect(JSON.parse(dataset.mlDetect)).toMatchObject({
      source: "canvas", candidates: 0, final: 0, stage: "candidates", reason: "no-candidates"
    });
  } finally {
    vi.unstubAllGlobals();
  }
});
