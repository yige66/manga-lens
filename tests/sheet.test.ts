import { describe, expect, it } from "vitest";
import type { ImageDataLike } from "../src/detect/detect.js";
import type { TextBlock } from "../src/shared/contracts.js";
import { buildContactSheet, type ContactSheetCanvasFactory } from "../src/providers/sheet.js";

function block(id: number): TextBlock {
  const rect = { x: id * 8, y: id * 4, w: 10, h: 8 };
  return {
    id,
    rect,
    normalizedBox: [0, 0, 100, 100],
    orientation: "h",
    sourceText: "",
    sourceLines: [],
    strokeMask: { bounds: rect, encoding: "none", threshold: 130, dilationPx: 0 },
    foreground: "#000000",
    background: "#ffffff",
    confidence: 0.9,
    inverted: false,
    lineCount: 1,
    manual: false
  };
}

describe("contact sheet builder", () => {
  it("computes a bounded grid and labels every candidate without a DOM", () => {
    const labels: string[] = [];
    const crops: unknown[] = [];
    const factory: ContactSheetCanvasFactory = {
      createCanvas(width, height) {
        const context = {
          fillStyle: "",
          font: "",
          textBaseline: "top",
          strokeStyle: "",
          lineWidth: 1,
          fillRect: () => undefined,
          strokeRect: () => undefined,
          fillText: (text: string) => { labels.push(text); },
          putImageData: () => undefined,
          drawImage: (...args: unknown[]) => { crops.push(args); }
        };
        return {
          width,
          height,
          getContext: () => context,
          toDataURL: (...args: unknown[]) => {
            expect(args).toEqual(["image/jpeg", 0.7]);
            return "data:image/jpeg;base64,sheet";
          }
        };
      },
      createImageData(data, width, height) { return { data, width, height }; }
    };
    const image: ImageDataLike = { width: 64, height: 48, data: new Uint8ClampedArray(64 * 48 * 4) };
    const sheet = buildContactSheet(image, [0, 1, 2].map(block), factory);

    expect(sheet).toMatchObject({ width: 360, height: 118, columns: 3, rows: 1, cellWidth: 120, cellHeight: 100 });
    expect(sheet.dataUrl).toBe("data:image/jpeg;base64,sheet");
    expect(labels).toEqual(["#0", "#1", "#2"]);
    expect(crops).toHaveLength(3);
  });

  it("labels retry blocks with their original source ids", () => {
    const labels: string[] = [];
    const factory: ContactSheetCanvasFactory = {
      createCanvas(width, height) {
        const context = {
          fillStyle: "", font: "", textBaseline: "top", strokeStyle: "", lineWidth: 1,
          fillRect: () => undefined, strokeRect: () => undefined,
          fillText: (text: string) => { labels.push(text); }, putImageData: () => undefined, drawImage: () => undefined
        };
        return { width, height, getContext: () => context, toDataURL: () => "data:image/jpeg;base64,sheet" };
      },
      createImageData(data, width, height) { return { data, width, height }; }
    };
    const image: ImageDataLike = { width: 64, height: 48, data: new Uint8ClampedArray(64 * 48 * 4) };
    const retryBlock = { ...block(0), sourceId: 16 };

    buildContactSheet(image, [retryBlock], factory);

    expect(labels).toEqual(["#16"]);
  });

  it("clamps the expanded cell crop to the source image edges", () => {
    const crops: unknown[][] = [];
    const factory: ContactSheetCanvasFactory = {
      createCanvas(width, height) {
        const context = {
          fillStyle: "", font: "", textBaseline: "top", strokeStyle: "", lineWidth: 1,
          fillRect: () => undefined, strokeRect: () => undefined, fillText: () => undefined,
          putImageData: () => undefined, drawImage: (...args: unknown[]) => { crops.push(args); }
        };
        return { width, height, getContext: () => context, toDataURL: () => "data:image/jpeg;base64,sheet" };
      },
      createImageData(data, width, height) { return { data, width, height }; }
    };
    const image: ImageDataLike = { width: 100, height: 100, data: new Uint8ClampedArray(100 * 100 * 4) };

    buildContactSheet(image, [{ ...block(0), rect: { x: 2, y: 3, w: 20, h: 20 } }], factory);

    expect(crops[0]?.slice(1, 5)).toEqual([0, 0, 32, 32]);
  });

  it("caps expanded cell crops at 1.6 times the block dimensions", () => {
    const crops: unknown[][] = [];
    const factory: ContactSheetCanvasFactory = {
      createCanvas(width, height) {
        const context = {
          fillStyle: "", font: "", textBaseline: "top", strokeStyle: "", lineWidth: 1,
          fillRect: () => undefined, strokeRect: () => undefined, fillText: () => undefined,
          putImageData: () => undefined, drawImage: (...args: unknown[]) => { crops.push(args); }
        };
        return { width, height, getContext: () => context, toDataURL: () => "data:image/jpeg;base64,sheet" };
      },
      createImageData(data, width, height) { return { data, width, height }; }
    };
    const image: ImageDataLike = { width: 200, height: 200, data: new Uint8ClampedArray(200 * 200 * 4) };

    buildContactSheet(image, [{ ...block(0), rect: { x: 80, y: 90, w: 10, h: 8 } }], factory);

    expect(crops[0]?.[3]).toBeLessThanOrEqual(16);
    expect(crops[0]?.[4]).toBeLessThanOrEqual(12);
    expect(crops[0]?.slice(3, 5)).toEqual([16, 12]);
  });

  it("preserves cell count and source-id order while expanding crops", () => {
    const labels: string[] = [];
    const crops: unknown[][] = [];
    const factory: ContactSheetCanvasFactory = {
      createCanvas(width, height) {
        const context = {
          fillStyle: "", font: "", textBaseline: "top", strokeStyle: "", lineWidth: 1,
          fillRect: () => undefined, strokeRect: () => undefined,
          fillText: (text: string) => { labels.push(text); },
          putImageData: () => undefined, drawImage: (...args: unknown[]) => { crops.push(args); }
        };
        return { width, height, getContext: () => context, toDataURL: () => "data:image/jpeg;base64,sheet" };
      },
      createImageData(data, width, height) { return { data, width, height }; }
    };
    const image: ImageDataLike = { width: 160, height: 120, data: new Uint8ClampedArray(160 * 120 * 4) };
    const blocks = [{ ...block(4), sourceId: 40 }, { ...block(1), sourceId: 10 }, { ...block(7), sourceId: 70 }];

    const sheet = buildContactSheet(image, blocks, factory);

    expect(sheet.columns).toBe(3);
    expect(sheet.rows).toBe(1);
    expect(labels).toEqual(["#40", "#10", "#70"]);
    expect(crops).toHaveLength(3);
  });

  it("pads all-caps multi-word sign crops above and below", () => {
    const crops: unknown[][] = [];
    const factory: ContactSheetCanvasFactory = {
      createCanvas(width, height) {
        const context = {
          fillStyle: "", font: "", textBaseline: "top", strokeStyle: "", lineWidth: 1,
          fillRect: () => undefined, strokeRect: () => undefined, fillText: () => undefined,
          putImageData: () => undefined, drawImage: (...args: unknown[]) => { crops.push(args); }
        };
        return { width, height, getContext: () => context, toDataURL: () => "data:image/jpeg;base64,sheet" };
      },
      createImageData(data, width, height) { return { data, width, height }; }
    };
    const image: ImageDataLike = { width: 100, height: 100, data: new Uint8ClampedArray(100 * 100 * 4) };
    const sign = { ...block(0), rect: { x: 30, y: 30, w: 20, h: 40 }, sourceText: "THE HOURAI MANOR" };

    buildContactSheet(image, [sign], factory);

    expect(crops[0]?.[2]).toBe(8);
    expect(crops[0]?.[4]).toBe(64);
  });

  it("keeps a dense 29-block JPEG sheet within the request size budget", () => {
    const factory: ContactSheetCanvasFactory = {
      createCanvas(width, height) {
        const context = {
          fillStyle: "", font: "", textBaseline: "top", strokeStyle: "", lineWidth: 1,
          fillRect: () => undefined, strokeRect: () => undefined, fillText: () => undefined,
          putImageData: () => undefined, drawImage: () => undefined
        };
        return {
          width,
          height,
          getContext: () => context,
          toDataURL: (type?: string, quality?: number) => {
            expect(type).toBe("image/jpeg");
            expect(quality).toBe(0.7);
            return `data:image/jpeg;base64,${"A".repeat(70_000)}`;
          }
        };
      },
      createImageData(data, width, height) { return { data, width, height }; }
    };
    const image: ImageDataLike = { width: 784, height: 1145, data: new Uint8ClampedArray(784 * 1145 * 4) };
    const sheet = buildContactSheet(image, Array.from({ length: 29 }, (_, id) => block(id)), factory);

    expect(sheet.width).toBe(360);
    expect(sheet.height).toBe(1_180);
    expect(sheet.dataUrl.length).toBeLessThan(80_000);
  });

  it("uses a 236x114 parent for an 88x33 child cell crop", () => {
    const crops: unknown[][] = [];
    const factory: ContactSheetCanvasFactory = {
      createCanvas(width, height) {
        const context = {
          fillStyle: "", font: "", textBaseline: "top", strokeStyle: "", lineWidth: 1,
          fillRect: () => undefined, strokeRect: () => undefined, fillText: () => undefined,
          putImageData: () => undefined, drawImage: (...args: unknown[]) => { crops.push(args); }
        };
        return { width, height, getContext: () => context, toDataURL: () => "data:image/jpeg;base64,sheet" };
      },
      createImageData(data, width, height) { return { data, width, height }; }
    };
    const image: ImageDataLike = { width: 800, height: 800, data: new Uint8ClampedArray(800 * 800 * 4) };
    const child = { ...block(13), rect: { x: 372, y: 567, w: 88, h: 33 } };
    const parent = { ...block(12), rect: { x: 351, y: 566, w: 236, h: 114 } };

    buildContactSheet(image, [child, parent], factory);

    expect(crops[0]?.slice(1, 5)).toEqual([339, 554, 260, 138]);
  });

  it("keeps the child crop when a containing block is smaller than four times its area", () => {
    const crops: unknown[][] = [];
    const factory: ContactSheetCanvasFactory = {
      createCanvas(width, height) {
        const context = {
          fillStyle: "", font: "", textBaseline: "top", strokeStyle: "", lineWidth: 1,
          fillRect: () => undefined, strokeRect: () => undefined, fillText: () => undefined,
          putImageData: () => undefined, drawImage: (...args: unknown[]) => { crops.push(args); }
        };
        return { width, height, getContext: () => context, toDataURL: () => "data:image/jpeg;base64,sheet" };
      },
      createImageData(data, width, height) { return { data, width, height }; }
    };
    const image: ImageDataLike = { width: 200, height: 200, data: new Uint8ClampedArray(200 * 200 * 4) };
    const child = { ...block(1), rect: { x: 60, y: 60, w: 20, h: 20 } };
    const parent = { ...block(2), rect: { x: 55, y: 55, w: 35, h: 35 } };

    buildContactSheet(image, [child, parent], factory);

    expect(crops[0]?.slice(1, 5)).toEqual([54, 54, 32, 32]);
  });

  it("allows parent aspect ratios up to 3.0 when choosing the smallest parent", () => {
    const crops: unknown[][] = [];
    const factory: ContactSheetCanvasFactory = {
      createCanvas(width, height) {
        const context = {
          fillStyle: "", font: "", textBaseline: "top", strokeStyle: "", lineWidth: 1,
          fillRect: () => undefined, strokeRect: () => undefined, fillText: () => undefined,
          putImageData: () => undefined, drawImage: (...args: unknown[]) => { crops.push(args); }
        };
        return { width, height, getContext: () => context, toDataURL: () => "data:image/jpeg;base64,sheet" };
      },
      createImageData(data, width, height) { return { data, width, height }; }
    };
    const image: ImageDataLike = { width: 500, height: 500, data: new Uint8ClampedArray(500 * 500 * 4) };
    const child = { ...block(1), rect: { x: 200, y: 200, w: 20, h: 20 } };
    const wide = { ...block(2), rect: { x: 190, y: 190, w: 90, h: 36 } };
    const larger = { ...block(3), rect: { x: 180, y: 180, w: 100, h: 100 } };
    const smaller = { ...block(4), rect: { x: 195, y: 195, w: 60, h: 60 } };

    buildContactSheet(image, [child, wide, larger, smaller], factory);

    expect(crops[0]?.slice(1, 5)).toEqual([178, 179, 114, 57]);
  });
});
