import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import * as dedupe from "../src/render/dedupe.js";
import * as erase from "../src/render/erase.js";
import * as quality from "../src/render/quality.js";
import type { TextBlock, TranslationEntry } from "../src/shared/contracts.js";
import { createImageGeometry } from "../src/content/geometry.js";
import { createImageEntry } from "../src/content/image-entry.js";
import { OverlayHost } from "../src/content/overlay-host.js";
import { filterDetectedBlocks } from "../src/content/detection-stages.js";
import { runPageVision } from "../src/providers/page-vision.js";
import { DEFAULT_SETTINGS } from "../src/shared/contracts.js";
import { makeRequest } from "./helpers/provider.js";

type Listener = (...args: unknown[]) => void;

class FakeElement {
  readonly dataset: Record<string, string> = {};
  readonly ownerDocument: FakeDocument;
  readonly children: FakeElement[] = [];
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Listener[]>();
  parentNode?: FakeElement;
  style: Record<string, string> = {};
  className = "";
  id = "";
  hidden = false;

  constructor(ownerDocument: FakeDocument) { this.ownerDocument = ownerDocument; }

  get isConnected(): boolean { return this === this.ownerDocument.documentElement || !!this.parentNode?.isConnected; }
  append(...children: FakeElement[]): void { for (const child of children) { child.parentNode = this; this.children.push(child); } }
  remove(): void { this.parentNode?.children.splice(this.parentNode.children.indexOf(this), 1); this.parentNode = undefined; }
  setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
  attachShadow(): FakeElement { const shadow = new FakeElement(this.ownerDocument); shadow.parentNode = this; return shadow; }
  addEventListener(type: string, listener: Listener): void { this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]); }
  removeEventListener(type: string, listener: Listener): void { this.listeners.set(type, (this.listeners.get(type) ?? []).filter((candidate) => candidate !== listener)); }
}

class FakeContext {
  transform(..._matrix: number[]): void { this.operations.push("transform"); }
  fillText(): void { this.operations.push("fillText"); }
  strokeText(): void { this.operations.push("strokeText"); }
  readonly operations: string[] = [];
  clearRect(): void { this.operations.push("clearRect"); }
  putImageData(_image: ImageData): void { this.operations.push("putImageData"); }
  save(): void { this.operations.push("save"); }
  restore(): void { this.operations.push("restore"); }
  beginPath(): void { this.operations.push("beginPath"); }
  rect(): void { this.operations.push("rect"); }
  clip(): void { this.operations.push("clip"); }
  measureText(value: string): { width: number; actualBoundingBoxAscent: number } { return { width: value.length * 10, actualBoundingBoxAscent: 8 }; }
}

class FakeCanvas extends FakeElement {
  width = 0;
  height = 0;
  readonly context = new FakeContext();
  getContext(): FakeContext { return this.context; }
}

class FakeImage extends FakeElement {
  naturalWidth = 4;
  naturalHeight = 4;
  getBoundingClientRect(): DOMRect { return { left: 0, top: 0, width: 400, height: 400, x: 0, y: 0, right: 400, bottom: 400, toJSON: () => ({}) } as DOMRect; }
  async decode(): Promise<void> { return undefined; }
}

class FakeDocument {
  readonly documentElement: FakeElement;
  readonly body: FakeElement;

  constructor() {
    this.documentElement = new FakeElement(this);
    this.body = this.documentElement;
  }

  createElement(tagName: string): FakeElement {
    if (tagName === "canvas") return new FakeCanvas(this);
    if (tagName === "img") return new FakeImage(this);
    return new FakeElement(this);
  }
}

class FakeImageData {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  constructor(data: Uint8ClampedArray, width: number, height: number) { this.data = data; this.width = width; this.height = height; }
}

const globals = globalThis as Record<string, unknown>;
let originalDocument: unknown;
let originalWindow: unknown;
let originalImageData: unknown;
let originalGetComputedStyle: unknown;

beforeEach(() => {
  originalDocument = globals.document;
  originalWindow = globals.window;
  originalImageData = globals.ImageData;
  originalGetComputedStyle = globals.getComputedStyle;
  const document = new FakeDocument();
  globals.document = document;
  globals.window = { devicePixelRatio: 1, addEventListener: () => undefined };
  globals.ImageData = FakeImageData;
  globals.getComputedStyle = () => ({ borderTopWidth: "0", borderRightWidth: "0", borderBottomWidth: "0", borderLeftWidth: "0", paddingTop: "0", paddingRight: "0", paddingBottom: "0", paddingLeft: "0", objectFit: "fill", objectPosition: "50% 50%" });
});

afterEach(() => {
  vi.restoreAllMocks();
  globals.document = originalDocument;
  globals.window = originalWindow;
  globals.ImageData = originalImageData;
  globals.getComputedStyle = originalGetComputedStyle;
});

async function render(host: OverlayHost, pageId = "page-1"): Promise<FakeElement> {
  const document = globals.document as FakeDocument;
  const image = new FakeImage(document);
  const geometry = createImageGeometry({ borderBox: { x: 0, y: 0, w: 400, h: 400 }, natural: { width: 4, height: 4 } });
  await host.renderTranslation(pageId, image as never, geometry, { data: new Uint8ClampedArray(4 * 4 * 4), width: 4, height: 4 }, [], []);
  return (host as unknown as { root: FakeElement }).root;
}

it("embeds the exact shared controls in the shadow root without external resources or document styles", () => {
  const host = new OverlayHost(document);
  const css = host.shadow.children[0].textContent!;
  for (const token of ["--ink: #121212", "--red: #ed002b", "--action: #dc0027", "--white: #fff", "--target: 44px",
    "--frame:", "--control-border:", "--panel-shadow:", "--slant:", "--bold:"]) expect(css).toContain(token);
  const shared = readFileSync(new URL("../src/ui/controls.css", import.meta.url), "utf8");
  expect(css.replaceAll("\r\n", "\n")).toContain(shared.replaceAll("\r\n", "\n"));
  for (const selector of [".translate-button", ".ml-text-translation", ".ml-text-close", ".debug-label"]) expect(css).toContain(selector);
  expect(css).toContain("forced-colors: active");
  expect(css).toContain("prefers-reduced-motion: no-preference");
  expect(css).not.toMatch(/url\(|@import|#F7F3EA|#B23A2E|\.popup|\.options/i);
});

it("names the image button's current action for keyboard and screen reader users", () => {
  const host = new OverlayHost(document);
  const entry = createImageEntry(document.createElement("img"), DEFAULT_SETTINGS);
  const button = host.button(entry, vi.fn());
  expect(button.textContent).toBe("译");
  expect(button.getAttribute("data-state")).toBe("translate");
  expect(button.getAttribute("aria-label")).toBe("翻译这张图片");
  for (const phase of ["detecting", "translating", "rendering", "failed", "ready"] as const) {
    entry.phase = entry.state.phase = phase;
    host.updateButton(button, entry);
    const busy = phase !== "failed" && phase !== "ready";
    expect(button.getAttribute("aria-busy")).toBe(String(busy));
    expect(button.getAttribute("data-state")).toBe(busy ? "busy" : phase === "failed" ? "retry" : "translate");
    expect(button.textContent).toBe(busy ? "处理中" : phase === "failed" ? "重试" : "译");
    expect(button.title).toContain(busy ? "处理中" : phase === "failed" ? "重试" : "显示译文");
  }
  entry.state.showingTranslation = true;
  host.updateButton(button, entry);
  expect(button.textContent).toBe("原文");
  expect(button.getAttribute("aria-label")).toBe("显示原文");
  expect(button.title).toBe("显示原文");
  expect(button.getAttribute("data-state")).toBe("original");
});

it("keeps an image button behind the selection card out of the tab order only while covered", () => {
  const host = new OverlayHost(document);
  const entry = createImageEntry(document.createElement("img"), DEFAULT_SETTINGS);
  const button = host.button(entry, vi.fn());
  let top = 64;
  button.getBoundingClientRect = () => ({ x: 288, y: top, width: 60, height: 44 }) as DOMRect;
  host.setCardBounds({ x: 20, y: 60, w: 320, h: 116 });
  expect(button.style.visibility).toBe("hidden");
  top = 300;
  host.updateButton(button, entry);
  expect(button.style.visibility).toBe("");
  top = 64;
  host.updateButton(button, entry);
  expect(button.style.visibility).toBe("hidden");
  host.setCardBounds();
  expect(button.style.visibility).toBe("");
});

it("hides stale image buttons off screen, on collapsed or hidden images, and restores them on return", () => {
  const host = new OverlayHost(document);
  const image = document.createElement("img");
  const entry = createImageEntry(image, DEFAULT_SETTINGS);
  const button = host.button(entry, vi.fn());
  Object.assign(window, { innerWidth: 390, innerHeight: 750 });
  let showing = true;
  image.checkVisibility = () => showing;
  const showAt = (left: number, top: number, width = 300, height = 600) => {
    image.getBoundingClientRect = () => ({ x: left, y: top, left, top, width, height, right: left + width, bottom: top + height }) as DOMRect;
    host.updateButton(button, entry);
    return button.style.visibility;
  };
  expect(showAt(0, -600)).toBe("hidden");
  expect(showAt(390, 0)).toBe("hidden");
  expect(showAt(0, 750)).toBe("hidden");
  expect(showAt(0, 0, 0, 0)).toBe("hidden");
  showing = false;
  expect(showAt(0, 0)).toBe("hidden");
  showing = true;
  expect(showAt(0, -100)).toBe("");
});

it("shows an empty result only after the final count and keeps failure retries and later translations usable", () => {
  const host = new OverlayHost(document);
  const entry = createImageEntry(document.createElement("img"), DEFAULT_SETTINGS);
  const button = host.button(entry, vi.fn());
  entry.phase = entry.state.phase = "ready";
  entry.state.showingTranslation = true;
  entry.renderedTranslations = 0;
  host.updateButton(button, entry);
  expect(button.textContent).toBe("无译文");
  expect(button.getAttribute("data-state")).toBe("empty");
  expect(button.getAttribute("aria-label")).toContain("保留原图");
  expect(button.disabled).toBe(true);
  entry.state.showingTranslation = false;
  entry.phase = entry.state.phase = "failed";
  host.updateButton(button, entry);
  expect(button.disabled).toBe(false);
  expect(button.textContent).toBe("重试");
  expect(button.getAttribute("data-state")).toBe("retry");
  entry.phase = entry.state.phase = "ready";
  entry.renderedTranslations = 1;
  host.updateButton(button, entry);
  expect(button.disabled).toBe(false);
  expect(button.getAttribute("aria-label")).toBe("显示译文");
});

describe("pre-render drops", () => {
  const rect = { x: 10, y: 10, w: 120, h: 60 };
  const block = { id: 0, rect, orientation: "h", sourceText: "HELLO", sourceLines: ["HELLO"] } as TextBlock;
  const normal: TranslationEntry = {
    id: 42, blockId: 0, translatedText: "Good morning", sourceText: "HELLO", status: "translated",
    textRect: rect, confidence: 1, overflow: false,
    style: { orientation: "h", color: "#111111", fill: "#ffffff", outline: 0, weight: 400, fontFamily: "sans", fontSize: 16, lineHeight: 1.18, align: "center", lineCount: 1, inferred: false }
  };

  async function renderEntries(entries: TranslationEntry[], blocks = [block], data = new Uint8ClampedArray(150 * 90 * 4).fill(255)) {
    const host = new OverlayHost(document);
    const image = document.createElement("img");
    const natural = { width: 150, height: 90 };
    const geometry = createImageGeometry({ borderBox: { x: 0, y: 0, w: 150, h: 90 }, natural });
    return host.renderTranslation("drops", image, geometry, { ...natural, data }, blocks, entries);
  }

  const black = { width: 150, height: 90, data: new Uint8ClampedArray(150 * 90) };

  it.each([true, false])("anchors a shifted box on its lettering, clears the last line and preserves the panel (vision=%s)", async vision => {
    const put = vi.spyOn(FakeContext.prototype, "putImageData");
    const input = { ...block, rect: { x: 12, y: 13, w: 94, h: 43 }, ...(vision ? { source: "vision" as const, forcePlate: true } : {}) };
    const data = new Uint8ClampedArray(150 * 90 * 4).fill(255);
    const pixel = (x: number, y: number) => (y * 150 + x) * 4;
    for (let y = 0; y < 90; y++) data.fill(0, pixel(44, y), pixel(44, y) + 3);
    // The reported region straddles a rule and misses the tail of every line.
    for (const top of [20, 34, 48, 62]) for (let left = 56; left < 120; left += 8) {
      for (let y = top; y < top + 10; y++) {
        for (let x = left; x < left + 6; x++) if (x === left || x === left + 5 || y === top) data.fill(0, pixel(x, y), pixel(x, y) + 3);
      }
    }
    const sentence = { ...normal, sourceText: "I DON'T THINK WE CAN FIND THE SAME TYPE.", translatedText: "我觉得我们找不到同款钥匙。" };
    const result = await renderEntries([sentence], [input], data);
    const { textRect, lines, status } = result.entries[0];
    expect(status).toBe("translated");
    expect(lines?.join("")).toBe(sentence.translatedText);
    expect(textRect.x).toBeGreaterThan(46);
    expect(textRect.x + textRect.w).toBeLessThanOrEqual(127);
    expect(textRect.y + textRect.h / 2).toBeCloseTo(46, -1);
    const pixels = put.mock.calls[0][0].data;
    expect(pixels[pixel(44, 36) + 3]).toBe(0);
    expect(pixels[pixel(23, 36) + 3]).toBe(0);
    expect(pixels[pixel(117, 68) + 3]).toBe(255);
  });

  it("keeps transcribed sound effects on their own ink and uses the slanted local style", async () => {
    const transform = vi.spyOn(FakeContext.prototype, "transform");
    const put = vi.spyOn(FakeContext.prototype, "putImageData");
    const data = new Uint8ClampedArray(150 * 90 * 4).fill(255);
    const pixel = (x: number, y: number) => (y * 150 + x) * 4;
    for (let i = 0; i < data.length; i += 4) data.fill(184, i, i + 3);
    for (let i = 0; i < 6; i++) {
      const top = 24 + i * 2, left = 30 + i * 9;
      for (let y = top; y < top + 9; y++) for (let x = left; x < left + 6; x++) {
        if (x <= left + 1 || y === top || y === top + 8) data.fill(0, pixel(x, y), pixel(x, y) + 3);
      }
    }
    const input = { ...block, source: "vision" as const, forcePlate: true, rect: { x: 26, y: 22, w: 60, h: 22 } };
    const result = await renderEntries([{ ...normal, sourceText: "SQUEAK", translatedText: "吱呀" }], [input], data);
    expect(result.entries[0].status).toBe("translated");
    expect(result.entries[0].style.slant).toBeCloseTo(12.53, 0);
    expect(transform).toHaveBeenCalled();
    expect(result.finalFallbacks).toBe(0);
    const pixels = put.mock.calls[0][0].data;
    expect(pixels[pixel(28, 42) + 3]).toBe(0);
    expect([...pixels.slice(pixel(30, 25), pixel(30, 25) + 4)]).toEqual([184, 184, 184, 255]);
  });

  it("clears joined letters on a baseline without touching the panel rule or a separate stroke", async () => {
    const put = vi.spyOn(FakeContext.prototype, "putImageData");
    const data = new Uint8ClampedArray(150 * 90 * 4).fill(255);
    const pixel = (x: number, y: number) => (y * 150 + x) * 4;
    const ink = (x: number, y: number) => data.fill(0, pixel(x, y), pixel(x, y) + 3);
    for (let x = 0; x < 150; x++) ink(x, 11);
    for (let x = 20; x < 116; x++) {
      if (x >= 52 && x < 92) ink(x, 26);
      if (x % 8 >= 6) continue;
      for (let y = 20; y < 32; y++) if (x % 8 < 2 || x % 8 >= 4 || y === 31) ink(x, y);
    }
    for (let x = 48; x < 90; x++) ink(x, 48);
    const input = { ...block, source: "vision" as const, forcePlate: true };
    await renderEntries([{ ...normal, sourceText: "HELLO FRIENDS", translatedText: "大家好" }], [input], data);
    const pixels = put.mock.calls[0][0].data;
    expect(pixels[pixel(64, 23) + 3]).toBe(255);
    expect(pixels[pixel(64, 11) + 3]).toBe(0);
    expect(pixels[pixel(64, 48) + 3]).toBe(0);
  });

  it("replaces large white display letters on dark artwork without a rectangular plate", async () => {
    const put = vi.spyOn(FakeContext.prototype, "putImageData");
    const data = new Uint8ClampedArray(150 * 90 * 4).fill(255);
    const pixel = (x: number, y: number) => (y * 150 + x) * 4;
    for (let y = 0; y < 90; y++) for (let x = 0; x < 150; x++) {
      const cell = (x - 15) % 20;
      const letter = x >= 15 && x < 135 && y >= 22 && y < 56 && cell < 15 && (cell < 6 || y < 29 || y >= 48);
      const fringe = x >= 15 && x < 135 && y >= 21 && y <= 56 && cell <= 15;
      if (!letter) data.fill(fringe ? 94 : 4 + (x + y) % 12, pixel(x,y), pixel(x,y) + 3);
    }
    const input = { ...block, source: "vision" as const, forcePlate: false, rect: { x: 12, y: 20, w: 126, h: 38 } };
    const result = await renderEntries([{ ...normal, sourceText: "SUMMER", translatedText: "盛夏" }], [input], data);
    const pixels = put.mock.calls[0][0].data;
    expect(result.entries[0].style.color).toBe("#ffffff");
    expect(result.entries[0].style.fontSize).toBeGreaterThan(22);
    expect(pixels[pixel(17, 30) + 3]).toBe(255);
    expect(pixels[pixel(17, 30)]).toBeLessThan(25);
    expect(pixels[pixel(32, 38) + 3]).toBe(0);
  });

  it.each([[true, "呼——"], [false, "呼——"], [true, "擦……"]] as const)("rotates vertical sound punctuation (vision=%s, %s)", async (vision, translatedText) => {
    const transform = vi.spyOn(FakeContext.prototype, "transform");
    const target = { ...block, rect: { x: 28, y: 5, w: 32, h: 80 },
      ...(vision ? { source: "vision" as const, forcePlate: false } : {}) };
    const data = new Uint8ClampedArray(150 * 90 * 4).fill(255);
    for (let i = 0; i < 5; i++) {
      const top = 8 + 15 * i, left = 32 + 4 * i;
      for (let y = top; y < top + 13; y++) for (let x = left; x < left + 8; x++) {
        const offset = (150 * y + x) * 4;
        if (x === left || y === top || y === top + 12) data.fill(0, offset, offset + 3);
      }
    }
    const sound = { ...normal, sourceText: "FWOOO", translatedText,
      style: { ...normal.style, inferred: true, orientation: "v" as const, slant: -15 } };
    const { entries: [entry] } = await renderEntries([sound], [target], data);
    expect(entry.status).toBe("translated");
    expect(entry.style.orientation).toBe("v");
    expect(entry.style.weight).toBeGreaterThanOrEqual(600);
    expect(entry.style.fontSize).toBeGreaterThanOrEqual(14);
    expect(entry.style.slant).toBeLessThan(-4);
    expect(entry.lines?.join("")).toBe(sound.translatedText);
    expect(transform.mock.calls.filter(([a, b]) => a === 0 && b === 1)).toHaveLength(2);
  });

  it("keeps local emphasis and an ink gutter when a narrow caption has no isolated glyphs", async () => {
    const target = { ...block, source: "vision" as const, forcePlate: true, rect: { x: 31, y: 5, w: 42, h: 80 } };
    const caption = { ...normal, sourceText: "AN AMAZING EXAMINATION!!", translatedText: "惊人的试探",
      style: { ...normal.style, inferred: true, weight: 700 as const } };
    const { entries: [entry] } = await renderEntries([caption], [target]);
    expect(entry.status).toBe("translated");
    expect(entry.style.weight).toBe(700);
    expect(entry.textRect.x).toBeGreaterThanOrEqual(34);
    expect(entry.textRect.x + entry.textRect.w).toBeLessThanOrEqual(70);
  });

  it("preserves a sleeve contour flanking a connected sound annotation, even inside its loose box", async () => {
    const put = vi.spyOn(FakeContext.prototype, "putImageData");
    const data = new Uint8ClampedArray(150 * 90 * 4).fill(255);
    const pixel = (x: number, y: number) => (y * 150 + x) * 4;
    const ink = (x: number, y: number) => data.fill(0, pixel(x, y), pixel(x, y) + 3);
    for (let x = 15; x < 93; x++) ink(x, 28 - Math.floor(x / 7));
    for (let x = 40; x < 75; x++) {
      const top = 30 + Math.floor((x - 40) / 4);
      for (let y = 0; y < 11; y++) if (y === 0 || y === 10 || x % 6 < 2) ink(x, top + y);
    }
    const target = { ...block, source: "vision" as const, forcePlate: false, rect: { x: 35, y: 19, w: 46, h: 32 } };
    const sound = { ...normal, sourceText: "SWISH...", translatedText: "唰……",
      style: { ...normal.style, inferred: true, slant: 15 } };
    const result = await renderEntries([sound], [target], data);
    const pixels = put.mock.calls[0][0].data;
    expect(result.entries[0].status).toBe("translated");
    expect(pixels[pixel(54, 33) + 3]).toBe(255);
    expect(pixels[pixel(42, 22) + 3]).toBe(0);
    expect(pixels[pixel(35, 23) + 3]).toBe(0);
  });

  it("repairs hollow sound dots with clean nearby screen tone, including the white centers", async () => {
    const put = vi.spyOn(FakeContext.prototype, "putImageData");
    const data = new Uint8ClampedArray(150 * 90 * 4).fill(255);
    const pixel = (x: number, y: number) => (y * 150 + x) * 4;
    const shade = (x: number, y: number, n: number) => data.fill(n, pixel(x, y), pixel(x, y) + 3);
    for (let y = 47; y < 90; y++) for (let x = 0; x < 150; x++) shade(x, y, (x + y) % 2 ? 204 : 232);
    for (let y = 0; y < 90; y++) shade(36, y, 0);
    for (const top of [9, 24, 39, 54, 69]) {
      for (let y = 0; y < 9; y++) for (let x = 0; x < 9; x++)
        shade(47 + x, top + y, x === 0 || x === 8 || y === 0 || y === 8 ? 0 : 255);
    }
    const target = { ...block, source: "vision" as const, forcePlate: false, rect: { x: 41, y: 6, w: 22, h: 75 } };
    await renderEntries([{ ...normal, sourceText: "ドン・・・", translatedText: "咚……" }], [target], data);
    const pixels = put.mock.calls[0][0].data;
    for (const x of [47, 51, 52, 55]) {
      expect(pixels[pixel(x, 73) + 3]).toBe(255);
      expect(pixels[pixel(x, 73)]).toBe((x + 73) % 2 ? 204 : 232);
    }
    expect(pixels[pixel(36, 73) + 3]).toBe(0);
  });

  it("keeps tiny angled sound annotations bold and legible inside their own clip", async () => {
    vi.spyOn(FakeContext.prototype, "measureText").mockImplementation(function (this: FakeContext, text: string) {
      const size = Number(/(\d+)px/.exec((this as unknown as CanvasRenderingContext2D).font)?.[1] ?? 10);
      return { width: size * text.length, actualBoundingBoxAscent: size * 0.8 };
    });
    const target = { ...block, source: "vision" as const, forcePlate: false, rect: { x: 35, y: 25, w: 40, h: 21 } };
    const sound = { ...normal, sourceText: "RUSTLE...", translatedText: "沙……",
      style: { ...normal.style, inferred: true, slant: -20 } };
    const data = new Uint8ClampedArray(150 * 90 * 4).fill(255);
    for (let x = 40; x < 70; x++) {
      const top = 29 + Math.round((x - 40) * 0.3);
      for (let y = top; y <= top + 3; y++) data.fill(0, (150 * y + x) * 4, (150 * y + x) * 4 + 3);
    }
    const { entries: [entry] } = await renderEntries([sound], [target], data);
    expect(entry.status).toBe("translated");
    expect(entry.style.weight).toBeGreaterThanOrEqual(600);
    expect(entry.style.fontSize).toBeGreaterThanOrEqual(12);
    expect(entry.style.slant).toBeGreaterThan(5);
    const radians = entry.style.slant! * Math.PI / 180;
    expect(entry.textRect.w * Math.cos(radians) + entry.textRect.h * Math.sin(radians)).toBeLessThanOrEqual(target.rect.w);
    expect(entry.textRect.h * Math.cos(radians) + entry.textRect.w * Math.sin(radians)).toBeLessThanOrEqual(target.rect.h);
    expect(entry.lines?.join("")).toBe(sound.translatedText);
  });

  it("preserves artwork beneath an unclustered vision region on textured paper", async () => {
    const put = vi.spyOn(FakeContext.prototype, "putImageData");
    const data = new Uint8ClampedArray(150 * 90 * 4).fill(255);
    for (let y = 0; y < 90; y++) for (let x = 0; x < 150; x++) {
      const offset = (y * 150 + x) * 4;
      data.fill((x + y) % 2 ? 150 : 220, offset, offset + 3);
    }
    const target = { ...block, source: "vision" as const, forcePlate: true };
    const result = await renderEntries([{ ...normal, translatedText: "你好" }], [target], data);
    expect(result.entries[0].status).toBe("translated");
    expect(result.rectPlates).toBe(0);
    expect(put.mock.calls[0][0].data[(150 * 40 + 70) * 4 + 3]).toBe(0);
  });

  it("partitions slightly overlapping vision boxes before size selection", async () => {
    const boxes = [15, 60].map((x, id) => ({ ...block, id, rect: { x, y: 15, w: 64, h: 56 }, source: "vision" as const, forcePlate: true }));
    const entries = boxes.map(({ id, rect }) => ({ ...normal, id, blockId: id, textRect: rect,
      translatedText: id ? "现在说这些还为时过早" : "我们才刚刚开始调查呢", sourceText: id ? "IT IS TOO SOON." : "WE JUST BEGAN." }));
    for (const ordered of [boxes, [...boxes].reverse()]) {
      const result = await renderEntries(entries, ordered);
      expect(result.entries.map(e => e.status)).toEqual(["translated", "translated"]);
      const [left, right] = result.entries.map(e => e.textRect);
      expect(left.x + left.w).toBeLessThanOrEqual(right.x);
    }
  });

  it.each([true, false])("preserves bounded local stroke, shadow and tilt without clipping the run (vision=%s)", async vision => {
    const transform = vi.spyOn(FakeContext.prototype, "transform");
    const target = vision ? { ...block, source: "vision" as const, forcePlate: true } : block;
    const entry = { ...normal, sourceText: "CRASH!", translatedText: "哐当！",
      style: { ...normal.style, weight: 700 as const, outline: 2, outlineColor: "#ffffff", shadow: 1,
        shadowColor: "#777777", slant: -12 } };
    const result = await renderEntries([entry], [target]);
    expect(result.entries[0].style).toMatchObject({ weight: 700, outline: 2, outlineColor: "#ffffff", shadow: 1, slant: -12 });
    expect(transform).toHaveBeenCalledOnce();
    const { x, y, w, h } = result.entries[0].textRect;
    const [a, b, c, d, e, f] = transform.mock.calls[0];
    for (const px of [x, x + w]) for (const py of [y, y + h]) {
      expect(a * px + c * py + e).toBeGreaterThanOrEqual(rect.x);
      expect(a * px + c * py + e).toBeLessThanOrEqual(rect.x + rect.w);
      expect(b * px + d * py + f).toBeGreaterThanOrEqual(rect.y);
      expect(b * px + d * py + f).toBeLessThanOrEqual(rect.y + rect.h);
    }
  });

  it.each([true, false])("keeps a short response inside its panel when a rule traverses the whole crop (vision=%s)", async vision => {
    const target = vision ? { ...block, source: "vision" as const, forcePlate: true } : block;
    const data = new Uint8ClampedArray(150 * 90 * 4).fill(255);
    const pixel = (x: number, y: number) => (y * 150 + x) * 4;
    for (let y = 0; y < 90; y++) data.fill(0, pixel(60, y), pixel(60, y) + 3);
    for (let y = 30; y < 45; y++) data.fill(0, pixel(93, y), pixel(95, y));
    const put = vi.spyOn(FakeContext.prototype, "putImageData");
    const result = await renderEntries([{ ...normal, sourceText: "I", translatedText: "是我" }], [target], data);
    const pixels = put.mock.calls[0][0].data;
    expect(result.entries[0].status).toBe("translated");
    expect(result.entries[0].textRect.x).toBeGreaterThan(63);
    expect(pixels[pixel(60, 40) + 3]).toBe(0);
    expect(pixels[pixel(25, 40) + 3]).toBe(0);
    expect(pixels[pixel(94, 40) + 3]).toBe(255);
  });

  it.each([true, false])("keeps impossible text out of the paint queue (vision=%s)", async (vision) => {
    const target = vision ? { ...block, source: "vision" as const, forcePlate: true } : block;
    const result = await renderEntries([{ ...normal, translatedText: "完整的译文".repeat(60) }], [target]);
    expect(result.entries[0]).toMatchObject({ status: "skipped", warning: "text-overflow" });
    expect(result.skippedBlocks).toEqual([{ blockId: 0, reason: "text-overflow" }]);
    expect(result.forcedPlates).toBe(0);
    expect(result.finalFallbacks).toBe(0);
  });

  it("excludes BY KASUMI YASUDA and watermarks from translation, erasure and fallback", async () => {
    const data = new Uint8ClampedArray(150 * 90 * 4).fill(255);
    for (let y = 15; y < 22; y++) data.fill(20, (150 * y + 20) * 4, (150 * y + 80) * 4);
    const imageData = new ImageData(data, 150, 90);
    const lines = ["BY KASUMI YASUDA", "Translation: K", "Lettering by A", "www.example.org", "Homepage: example.org", "在本站在线阅读", "<example.org>"];
    const credits = lines.map(sourceText => ({ ...block, sourceText }));
    credits.push({ ...block, rect: { ...rect, h: 23 }, textLikelihood: 0.049 });
    for (const credit of credits) {
      const detection = filterDetectedBlocks({ imageData, source: "canvas" }, [credit]);
      expect(detection.providerBlocks).toEqual([]);
      expect(detection.detectorSkipped).toContainEqual({ blockId: 0, reason: "credit-line" });
      const result = erase.eraseBlocks(imageData, [credit]);
      expect(result.skippedBlocks).toEqual([{ blockId: 0, reason: "credit-line" }]);
      expect(result.mask.some(Boolean)).toBe(false);
      expect(result.changedPx).toBe(0);
    }
    const rendered = await renderEntries([{ ...normal, sourceText: lines[0] }], [block], data);
    expect(rendered.entries[0]).toMatchObject({ status: "skipped", warning: "credit-line" });
    expect(rendered.finalFallbacks).toBe(0);
  });

  it("passes a 2000 px solid black block through the art guard", () => {
    const small = { ...block, rect: { ...rect, w: 50, h: 40 } };
    expect(quality.isArtBlock(black, small)).toBe(false);
    expect(quality.filterArtBlocks(black, [small])).toMatchObject({ blocks: [small], skipped: [], protectedRects: [] });
  });

  it("protects a detector credit from both the white vision plate and its lettering", async () => {
    const parent = { ...block, source: "vision" as const, forcePlate: true };
    const credit = { ...block, id: 18, sourceText: "Translation: K", rect: { x: 40, y: 43, w: 75, h: 16 } };
    const data = new Uint8ClampedArray(150 * 90 * 4).fill(255);
    const ink = (y: number) => (150 * y + 70) * 4;
    for (const y of [27, 47]) data.fill(0, ink(y), ink(y) + 3);
    const imageData = new ImageData(data, 150, 90);
    const detection = filterDetectedBlocks({ imageData, source: "canvas" }, [credit]);
    expect(detection.detectorSkipped).toContainEqual({ blockId: credit.id, reason: "credit-line" });
    expect(detection.art.protectedRects).toContainEqual(credit.rect);
    const put = vi.spyOn(FakeContext.prototype, "putImageData");
    const host = new OverlayHost(document);
    const geometry = createImageGeometry({ borderBox: { x: 0, y: 0, w: 150, h: 90 }, natural: imageData });
    const result = await host.renderTranslation("credit", document.createElement("img"), geometry, imageData,
      [parent], [{ ...normal, translatedText: "你好" }], [], detection.art.protectedRects, [], detection.creditRects);
    const layer = put.mock.calls[0][0].data;
    expect(layer[ink(27) + 3]).toBe(255);
    expect(layer[ink(47) + 3]).toBe(0);
    const entry = result.entries[0];
    expect(entry.status).toBe("translated");
    expect(entry.textRect.y + entry.textRect.h).toBeLessThanOrEqual(credit.rect.y);
  });

  it.each([true, false])("keeps light text on a dark background when a matched vision correction wins (sparse=%s)", async sparse => {
    const dark = { x: 45, y: 25, w: 60, h: 40 };
    const detector = { ...makeRequest().blocks[0], rect: dark, inverted: true,
      foreground: "#ffffff", background: "#141414" };
    const data = new Uint8ClampedArray(150 * 90 * 4);
    for (let i = 0; i < data.length; i += 4) data.set([20, 20, 20, 255], i);
    for (let y = 38; y < 52; y++) for (let x = 54; x <= 96; x += 7) {
      if (sparse && (x !== 75 || y !== 45)) continue;
      const i = (y * 150 + x) * 4;
      data.fill(255, i, i + 8);
    }
    const image = new ImageData(data, 150, 90);
    const result = await runPageVision(image, [detector], { ...DEFAULT_SETTINGS, provider: "openai" },
      { request: async () => ({ lines: [{ en: "Hello!", zh: "你好！", box: [300, 278, 400, 444] }] }) });
    const put = vi.spyOn(FakeContext.prototype, "putImageData");
    const rendered = await renderEntries(result.entries, [result.refinements.get(0) ?? detector], data);
    expect(rendered.entries[0].status).toBe("translated");
    const pixels = put.mock.calls[0][0].data;
    const center = (45 * 150 + 75) * 4;
    expect(pixels[center + 3]).toBe(255);
    expect(pixels[center]).toBeLessThan(50);
    if (sparse) expect(pixels[(30 * 150 + 50) * 4 + 3]).toBe(0);
    expect(rendered.entries[0].style.color).toBe("#ffffff");
  });

  it("uses each bubble's own paper for contrast when dark and light neighbours share an erase pass", async () => {
    const blocks = [0, 1].map(id => ({
      ...block, id, inverted: id === 1, rect: { x: 40, y: 10 + id * 39, w: 70, h: 30 }
    }));
    const data = new Uint8ClampedArray(150 * 90 * 4).fill(255);
    for (let y = 0; y < 90; y++) for (let x = 0; x < 150; x++) {
      const inverted = y >= 45;
      const localY = y - (inverted ? 49 : 10);
      const ink = localY >= 8 && localY < 22 && x >= 53 && x < 98 && x % 7 < 2;
      const i = (y * 150 + x) * 4;
      data.fill(ink === inverted ? 255 : 20, i, i + 3);
    }
    const entries = blocks.map(({ id, rect }) => ({
      ...normal, id, blockId: id, textRect: rect, translatedText: id ? "晚安" : "早安"
    }));
    const put = vi.spyOn(FakeContext.prototype, "putImageData");
    const result = await renderEntries(entries, blocks, data);
    expect(result.finalFallbacks).toBe(0);
    expect(result.entries.map(e => e.status)).toEqual(["translated", "translated"]);
    const pixels = put.mock.calls[0][0].data;
    expect([...pixels.slice((64 * 150 + 56) * 4, (64 * 150 + 57) * 4)]).toEqual([20, 20, 20, 255]);
    const [day, night] = result.entries.map(e => e.style);
    expect(day.color).toBe("#111111");
    expect(night).toMatchObject({ color: "#ffffff", fill: "#141414",
      outline: day.outline, outlineColor: day.outlineColor, fontFamily: day.fontFamily, weight: day.weight });
  });

  it("rejects a 4000 px solid black block and includes the 3000 px boundary", () => {
    for (const w of [100, 75]) {
      const large = { ...block, rect: { ...rect, w, h: 40 } };
      expect(quality.isArtBlock(black, large)).toBe(true);
      expect(quality.filterArtBlocks(black, [large]).protectedRects).toEqual([large.rect]);
    }
  });

  it("writes bounded rejection statistics to mlArt for the latest pass", () => {
    const candidates = Array.from({ length: 21 }, (_, id) => ({ ...block, id }));
    expect(quality.filterArtBlocks(black, candidates).skipped).toHaveLength(21);
    const { dataset } = document.documentElement;
    expect(dataset.mlArt).toBeDefined();
    expect(dataset.mlArt!.length).toBeLessThanOrEqual(4000);
    expect(JSON.parse(dataset.mlArt!)).toEqual(candidates.slice(0, 20).map(({ id }) => ({
      id, rect: [10, 10, 120, 60], dark: 1, midtone: 0, run: 60, area: 7200
    })));
    quality.filterArtBlocks(black, []);
    expect(dataset.mlArt).toBe("[]");
  });

  it("rejects solid black before dispatch and leaves the erase layer transparent", async () => {
    const data = new Uint8ClampedArray(150 * 90 * 4);
    for (let i = 3; i < data.length; i += 4) data[i] = 255;
    const guarded = quality.filterArtBlocks({ width: 150, height: 90, data }, [block]);
    expect(guarded.blocks).toEqual([]);
    expect(guarded.skipped).toEqual([{ blockId: 0, reason: "line-art-guard:art" }]);
    const put = vi.spyOn(FakeContext.prototype, "putImageData");
    const result = await renderEntries([], guarded.blocks, data);
    expect(result).toMatchObject({ maskPlates: 0, rectPlates: 0 });
    expect(put.mock.calls[0][0].data.some(Boolean)).toBe(false);
  });

  it("rejects gray screentone and protects dark plates above 20% midtones", () => {
    const data = new Uint8ClampedArray(150 * 90).fill(255);
    const image = { width: 150, height: 90, data };
    for (let y = 10; y < 70; y++) for (let x = 10; x < 130; x += 4) {
      data[y * 150 + x] = 128;
      if (y === 20 || y === 45) data[y * 150 + x + 1] = 0;
    }
    expect(quality.isArtBlock(image, block)).toBe(false);
    expect(quality.safePlateFill(image, block, [30, 30, 30])).toEqual([255, 255, 255]);
    expect(quality.safePlateFill(image, block, [90, 90, 90])).toEqual([90, 90, 90]);
    for (let y = 10; y < 70; y++) for (let x = 12; x < 130; x += 4) data[y * 150 + x] = 128;
    expect(quality.isArtBlock(image, block)).toBe(true);
  });

  it("accepts two narrow rows of black glyphs on white but not a single band", () => {
    const data = new Uint8ClampedArray(150 * 90).fill(255);
    const image = { width: 150, height: 90, data };
    for (const top of [20, 45]) {
      for (let y = top; y < top + 9; y++) for (let x = 15; x < 125; x += 10) {
        const start = y * 150 + x;
        data.fill(0, start, start + (y === top ? 6 : 2));
      }
      expect(quality.isArtBlock(image, block)).toBe(top === 20);
    }
    // Preserve both bands and low coverage but turn the glyphs into thick strokes.
    data.fill(255);
    for (const top of [20, 45]) for (let y = top; y < top + 9; y++) {
      data.fill(0, y * 150 + 15, y * 150 + 45);
    }
    expect(quality.isArtBlock(image, block)).toBe(true);
  });

  it("keeps empty provider results out of duplicate erase coverage and overlapping plates", async () => {
    const empty = { ...block, id: 21, rect: { x: 40, y: 35, w: 10, h: 10 } };
    const put = vi.spyOn(FakeContext.prototype, "putImageData");
    const eraseCalls = vi.spyOn(erase, "eraseBlocks");
    const data = new Uint8ClampedArray(150 * 90 * 4).fill(255);
    const start = (35 * 150 + 41) * 4;
    data.fill(0, start, start + 3);
    const result = await renderEntries([normal, { ...normal, id: 43, blockId: 21, sourceText: "  " }], [block, empty], data);
    expect(result.entries[1].status).toBe("skipped");
    expect(result.skippedBlocks).toContainEqual({ blockId: 21, reason: "no-text" });
    expect(new Set(eraseCalls.mock.calls.flatMap(call => call[1].map(item => item.id)))).toEqual(new Set([0]));
    expect(put.mock.calls[0][0].data[start + 3]).toBe(0);
  });

  it("does not restore a nested detector fragment over a translated sentence", async () => {
    const child = { ...block, id: 21, rect: { x: 40, y: 35, w: 50, h: 12 } };
    const put = vi.spyOn(FakeContext.prototype, "putImageData");
    const data = new Uint8ClampedArray(150 * 90 * 4).fill(255);
    const start = (35 * 150 + 41) * 4;
    data.fill(0, start, start + 3);
    await renderEntries([{ ...normal, sourceText: "I thought you had already checked?" }], [block, child], data);
    expect(put.mock.calls[0][0].data[start + 3]).toBe(255);
  });

  it("keeps a vision plate from erasing an empty transcription or a manual region", async () => {
    const parent = { ...block, source: "vision" as const, forcePlate: true };
    const child = { ...block, id: 21, rect: { x: 40, y: 35, w: 10, h: 10 } };
    const put = vi.spyOn(FakeContext.prototype, "putImageData");
    const data = new Uint8ClampedArray(150 * 90 * 4).fill(255);
    const start = (35 * 150 + 41) * 4;
    data.fill(0, start, start + 3);
    for (const manual of [false, true]) {
      const entries = manual ? [normal] : [normal, { ...normal, id: 43, blockId: 21, sourceText: " " }];
      const result = await renderEntries(entries, [parent, { ...child, manual }], data);
      expect(result.entries[0].status).toBe("translated");
      expect(put.mock.calls.at(-1)![0].data[start + 3]).toBe(0);
    }
  });

  it("wraps adjacent vision dialogue before it crosses the neighbouring text", async () => {
    const boxes = [20, 57].map((x, id) => ({
      ...block, id, rect: { x, y: 20, w: 36, h: 30 }, source: "vision" as const, forcePlate: true
    }));
    const entries = boxes.map(({ id, rect }) => ({
      ...normal, id, blockId: id, textRect: rect, sourceText: id ? "DON'T GO!" : "WAIT FOR ME!",
      translatedText: id ? "别走好吗" : "等等我呀"
    }));
    const result = await renderEntries(entries, boxes);
    expect(result.entries.map(item => item.status)).toEqual(["translated", "translated"]);
    const [left, right] = result.entries.map(item => item.textRect);
    expect(left.x + left.w).toBeLessThanOrEqual(right.x);
  });

  it("uses a transcribed vision box within a broad detector region without whitening its surroundings", async () => {
    const parent = { ...block, source: "vision" as const, forcePlate: true, rect: { x: 50, y: 20, w: 80, h: 50 } };
    const broad = { ...block, id: 21, rect: { x: 4, y: 30, w: 102, h: 45 } };
    const put = vi.spyOn(FakeContext.prototype, "putImageData");
    const data = new Uint8ClampedArray(150 * 90 * 4).fill(255);
    const ink = (x: number) => (35 * 150 + x) * 4;
    for (const x of [49, 65, 111]) data.fill(0, ink(x), ink(x) + 3);
    const host = new OverlayHost(document);
    const natural = { width: 150, height: 90 };
    const geometry = createImageGeometry({ borderBox: { x: 0, y: 0, w: 150, h: 90 }, natural });
    await host.renderTranslation("vision", document.createElement("img"), geometry, { ...natural, data },
      [parent, broad], [{ ...normal, textRect: parent.rect, translatedText: "你好" }], [21],
      [{ x: 101, y: 22, w: 30, h: 42 }]);
    const pixels = put.mock.calls[0][0].data;
    expect(pixels[ink(65) + 3]).toBe(255);
    expect(pixels[ink(111) + 3]).toBe(255);
    expect(pixels[ink(49) + 3]).toBe(0);
  });

  it("covers protruding words only when the sentence is painted on white paper", async () => {
    const word = { ...block, id: 22, rect: { x: 85, y: 11, w: 62, h: 22 } };
    const put = vi.spyOn(FakeContext.prototype, "putImageData");
    const start = (20 * 150 + 138) * 4;
    const sentence = { ...normal, sourceText: "The first line extends to the right." };
    for (const [fragment, background, covered] of [
      [word, 255, true], [{ ...word, manual: true }, 255, false], [word, 185, false],
      [{ ...word, rect: { x: 122, y: 11, w: 26, h: 22 } }, 255, false]
    ] as const) {
      const data = new Uint8ClampedArray(150 * 90 * 4).fill(background);
      // Simulate dense lettering in the overlap and a lighter line ending.
      for (let y = 12; y < 32; y++) for (let x = 79; x < 129; x += 2) {
        const offset = (y * 150 + x) * 4;
        data.fill(0, offset, offset + 3);
      }
      data.fill(0, start, start + 3);
      const result = await renderEntries([sentence], [block, fragment], data);
      expect(put.mock.calls.at(-1)![0].data[start + 3]).toBe(covered ? 255 : 0);
      expect(result.skippedBlocks).toContainEqual({ blockId: word.id, reason: "no-entry" });
    }
  });

  it("erases the clipped end of a transcribed crop while keeping the next panel line", async () => {
    const host = new OverlayHost(document);
    const natural = { width: 850, height: 140 };
    const area = { x: 106, y: 50, w: 49, h: 34 };
    const geometry = createImageGeometry({ borderBox: { x: 0, y: 0, w: 850, h: 140 }, natural });
    const put = vi.spyOn(FakeContext.prototype, "putImageData");
    const data = new Uint8ClampedArray(850 * 140 * 4).fill(255);
    const offset = (x: number, y: number) => (850 * y + x) * 4;
    for (let y = 0; y < 140; y++) data.fill(0, offset(90, y), offset(90, y) + 3);
    for (let y = 53; y < 81; y++) data.fill(0, offset(96, y), offset(96, y) + 3);
    for (let x = 96; x < 114; x++) data.fill(0, offset(x, 80), offset(x, 80) + 3);
    await host.renderTranslation("clipped", document.createElement("img"), geometry, { ...natural, data },
      [{ ...block, rect: area }], [{ ...normal, textRect: area, sourceText: "Look!!", translatedText: "快看！" }]);
    const pixels = put.mock.calls.at(-1)![0].data;
    expect(pixels[offset(96, 65) + 3]).toBe(255);
    expect(pixels[offset(90, 65) + 3]).toBe(0);
  });

  it("harmonizes inferred dialogue lettering without overriding explicit styles", async () => {
    for (const target of [block, { ...block, source: "vision" as const, forcePlate: true }]) {
      const auto = { ...normal, style: { ...normal.style, inferred: true } };
      const rendered = await renderEntries([auto], [target]);
      expect(rendered.entries[0].style).toMatchObject({ fontFamily: "sans", weight: 500, align: "center" });
      const custom = { ...normal, style: { ...normal.style, fontFamily: "serif" as const, weight: 700 as const } };
      const explicit = await renderEntries([custom], [target]);
      expect(explicit.entries[0].style).toMatchObject({ fontFamily: "serif", weight: 700 });
    }
  });

  it("uses a single face, stroke and alignment for both canvas measurement and drawing across all page paths", async () => {
    const source = [
      { ...block, rect: { x: 5, y: 5, w: 58, h: 36 } },
      { ...block, id: 1, source: "vision" as const, forcePlate: true, rect: { x: 76, y: 4, w: 65, h: 21 } },
      { ...block, id: 2, rect: { x: 50, y: 52, w: 68, h: 31 } }
    ];
    const entries = source.map(({ id, rect }) => ({
      ...normal, id, blockId: id, textRect: rect, translatedText: ["先走吧！", "快看！", "好的。"][id],
      sourceText: ["Go ahead!", "Look!", "All right."][id],
      style: { ...normal.style, fontFamily: (["serif", "rounded", "handwritten"] as const)[id],
        weight: ([700, 300, 400] as const)[id], align: (["right", "left", "center"] as const)[id],
        outline: id + 3, outlineColor: "red", slant: id * 7, shadow: id + 2, shadowColor: "blue" }
    }));
    const input = structuredClone(entries);
    const measured = new Set<string>(), painted = new Set<string>();
    const face = (context: FakeContext) => (context as unknown as CanvasRenderingContext2D).font.replace(/\d+px/, "SIZE");
    vi.spyOn(FakeContext.prototype, "measureText").mockImplementation(function(this: FakeContext, value) {
      measured.add(face(this));
      return { width: value.length * 10, actualBoundingBoxAscent: 8 };
    });
    vi.spyOn(FakeContext.prototype, "fillText").mockImplementation(function(this: FakeContext) {
      const ctx = this as unknown as CanvasRenderingContext2D;
      painted.add([face(this), ctx.textAlign, ctx.lineWidth, ctx.strokeStyle, ctx.shadowBlur || 0].join("|"));
    });
    // The third result is recovered in the final fallback, after the regular and vision passes.
    vi.spyOn(dedupe, "dedupeTranslationEntries").mockReturnValueOnce({ entries: entries.slice(0, 2), skipped: [] });
    const data = new Uint8ClampedArray(150 * 90 * 4).fill(255);
    for (let y = 15; y < 29; y++) for (let x = 14; x < 56; x += 6) {
      const i = (y * 150 + x) * 4;
      data.fill(0, i, i + 3);
    }
    const result = await renderEntries(entries, source, data);
    expect(entries).toEqual(input);
    expect(result.entries.every(entry => entry.status === "translated")).toBe(true);
    expect(result.entries[1].warning).toBe("page-vision");
    expect(result.entries[2].warning).toBe("final-fallback");
    expect(new Set(result.entries.map(entry => entry.style.fontSize)).size).toBeGreaterThan(1);
    for (const entry of result.entries) expect(entry.style).toMatchObject({
      fontFamily: "sans", weight: 500, slant: 0, align: "center", lineHeight: 1.18, outline: 1, shadow: 0
    });
    expect([...measured]).toEqual([expect.stringMatching(/^500 SIZE "Manga Lens Noto Sans SC"/)]);
    expect([...painted]).toEqual([[...measured][0] + "|center|1|" + result.entries[0].style.outlineColor + "|0"]);
  });

  it("takes an explicit page majority once and resets the decision on the next image", async () => {
    const blocks = [0, 1, 2].map(id => ({ ...block, id, source: "vision" as const, forcePlate: true,
      rect: { x: id * 48 + 4, y: 15, w: 40, h: 55 } }));
    const entries = blocks.map(({ id, rect }) => ({
      ...normal, id, blockId: id, textRect: rect, translatedText: ["一起", "走吧", "等等"][id],
      style: { ...normal.style, fontFamily: id ? "serif" as const : "sans" as const,
        weight: id ? 700 as const : 400 as const, align: "right" as const }
    }));
    for (const items of [entries, [...entries].reverse()]) {
      const result = await renderEntries(items, blocks);
      expect(result.entries).toHaveLength(3);
      for (const entry of result.entries) expect(entry).toMatchObject({ status: "translated",
        style: { fontFamily: "serif", weight: 700, align: "center" } });
    }
    const next = await renderEntries([{ ...normal, style: { ...normal.style, inferred: true } }]);
    expect(next.entries[0].style).toMatchObject({ fontFamily: "sans", weight: 500 });
  });

  it("retains a bubble outline crossing the corner of a vision plate", async () => {
    const put = vi.spyOn(FakeContext.prototype, "putImageData");
    const data = new Uint8ClampedArray(150 * 90 * 4).fill(255);
    for (let x = 0; x < 30; x++) data.fill(0, (150 * (30 - x) + x) * 4, (150 * (30 - x) + x) * 4 + 3);
    await renderEntries([normal], [{ ...block, source: "vision", forcePlate: true }], data);
    const layer = put.mock.calls[0][0].data;
    expect(layer[(15 * 150 + 15) * 4 + 3]).toBe(0);
    expect(layer[(35 * 150 + 70) * 4 + 3]).toBe(255);
  });

  it.each([true, false])("protects light screentone beyond a diagonal outline without restoring interior letters (closed=%s)", async closed => {
    const put = vi.spyOn(FakeContext.prototype, "putImageData");
    const data = new Uint8ClampedArray(150 * 90 * 4).fill(255);
    const offset = (x: number, y: number) => (150 * y + x) * 4;
    for (let x = 7; x <= 23; x++) for (let y = 7; y <= 23; y++) {
      if (x + y < 30) data.fill(214, offset(x, y), offset(x, y) + 3);
      if (x + y === 30 && (closed || x < 14 || x > 16)) data.fill(0, offset(x, y), offset(x, y) + 3);
    }
    data.fill(0, offset(18, 19), offset(18, 19) + 3);
    const result = await renderEntries([normal], [{ ...block, source: "vision", forcePlate: true }], data);
    expect(result.entries[0].status).toBe("translated");
    const layer = put.mock.calls[0][0].data;
    expect(layer[offset(9, 11) + 3]).toBe(closed ? 0 : 255);
    expect(layer[offset(12, 18) + 3]).toBe(0);
    expect([...layer.slice(offset(18, 19), offset(18, 19) + 4)]).toEqual([255, 255, 255, 255]);
  });

  it("reflows vision lettering away from an outline protruding into the box", async () => {
    const data = new Uint8ClampedArray(150 * 90 * 4).fill(255);
    for (let x = 0; x <= 17; x++) {
      const offset = (40 * 150 + x) * 4;
      data.fill(0, offset, offset + 3);
    }
    const result = await renderEntries([{ ...normal, translatedText: "明天我们一起去图书馆吧" }],
      [{ ...block, source: "vision", forcePlate: true }], data);
    expect(result.entries[0].status).toBe("translated");
    expect(result.entries[0].textRect.x).toBeGreaterThan(18);
    expect(result.entries[0].lines?.join("")).toBe("明天我们一起去图书馆吧");
  });

  it("leaves clearance at the narrow side of an asymmetric balloon", async () => {
    const data = new Uint8ClampedArray(150 * 90 * 4).fill(255);
    for (let y = 0; y < 90; y++) {
      const x = 92 + Math.floor(Math.abs(y - 40) / 2);
      const offset = (150 * y + x) * 4;
      data.fill(0, offset, offset + 3);
    }
    const result = await renderEntries([{ ...normal, translatedText: "他也太喜欢他了！" }],
      [{ ...block, rect: { x: 10, y: 10, w: 94, h: 69 }, source: "vision", forcePlate: true }], data);
    const placed = result.entries[0];
    expect(placed.status).toBe("translated");
    expect(placed.textRect.x + placed.textRect.w).toBeLessThanOrEqual(90);
    expect(placed.lines?.join("")).toBe(placed.translatedText);
  });

  it("recognizes dense lettering enclosed by a white margin only on a residual retry", () => {
    const image = { width: 150, height: 90, data: new Uint8ClampedArray(150 * 90 * 4).fill(255) };
    for (let y = 13; y < 67; y++) for (let x = 13; x < 127; x += 3) {
      const offset = (150 * y + x) * 4;
      image.data.fill(0, offset, offset + 3);
    }
    expect(quality.whiteBubbleRect(image, rect)).toBeUndefined();
    expect(quality.whiteBubbleRect(image, rect, true)).toEqual(rect);
    image.data.fill(0);
    expect(quality.whiteBubbleRect(image, rect, true)).toBeUndefined();
  });

  it("changes only masked pixels without dilation", () => {
    const pixels = new Uint8ClampedArray(12).fill(37);
    erase.drawMaskPlate(pixels, 3, 1, new Uint8Array([0, 1, 0]), [30, 60, 90], 0);
    expect([...pixels]).toEqual([37, 37, 37, 37, 30, 60, 90, 255, 37, 37, 37, 37]);
  });

  it("limits the wide artwork fallback to ink width plus four pixels", async () => {
    vi.spyOn(dedupe, "dedupeTranslationEntries").mockReturnValueOnce({ entries: [], skipped: [] });
    const put = vi.spyOn(FakeContext.prototype, "putImageData");
    const data = new Uint8ClampedArray(150 * 90 * 4).fill(199);
    for (const x of [4, 40, 41, 42]) data.fill(0, (35 * 150 + x) * 4, (35 * 150 + x) * 4 + 3);
    const result = await renderEntries([normal], [block], data);
    const pixels = put.mock.calls[0][0].data;
    const columns = Array.from({ length: 150 }, (_, x) => x).filter(x => pixels[(35 * 150 + x) * 4 + 3]);
    expect(columns).toEqual([38, 39, 40, 41, 42, 43, 44]);
    expect(result).toMatchObject({ maskPlates: 1, rectPlates: 0, finalFallbacks: 1 });
  });

  it("draws only the larger block for matching translations at IoU 0.6", async () => {
    const draw = vi.spyOn(FakeContext.prototype, "fillText");
    const small = { ...block, id: 21, rect: { ...rect, w: 72 } };
    const result = await renderEntries([{ ...normal, id: 43, blockId: 21, translatedText: "HI!" }, { ...normal, translatedText: "Hi" }], [small, block]);
    expect(result.entries[0]).toMatchObject({ status: "skipped", warning: "duplicate-render" });
    expect(result.entries[1].status).toBe("translated");
    expect(result.skippedBlocks).toContainEqual({ blockId: 21, reason: "duplicate-render" });
    expect(draw).toHaveBeenCalledTimes(1);
  });

  async function renderDuplicate(x: number) {
    const survivor = { ...normal, translatedText: "Hi" };
    const line = { ...normal, id: 43, blockId: 21, sourceText: "crosses my mind", translatedText: "Mind" };
    vi.spyOn(dedupe, "dedupeTranslationEntries").mockReturnValueOnce({
      entries: [survivor], skipped: [{ entryId: line.id, blockId: 21, reason: "duplicate-line" }]
    });
    vi.spyOn(erase, "canDrawAfterErase").mockReturnValueOnce(true);
    return renderEntries([survivor, line], [block, { ...block, id: 21, rect: { x, y: 35, w: 40, h: 10 } }], new Uint8ClampedArray(150 * 90 * 4).fill(199));
  }

  it("draws an uncovered duplicate-line inside a larger rendered block on an opaque plate", async () => {
    const draw = vi.spyOn(FakeContext.prototype, "fillText");
    const plate = vi.spyOn(erase, "drawErasePlate");
    const result = await renderDuplicate(10);
    expect(result.entries[1]).toMatchObject({ status: "translated", warning: "final-fallback" });
    expect(result).toMatchObject({ finalFallbacks: 1, orphanGroups: 0, forcedPlates: 1 });
    expect(result.skippedBlocks).not.toContainEqual({ blockId: 21, reason: "duplicate-line" });
    expect(plate).toHaveBeenCalledWith(expect.anything(), 150, 90, expect.anything(), [255, 255, 255], 1);
    expect(draw).toHaveBeenCalledWith("Mind", expect.any(Number), expect.any(Number));
  });

  it("does not redraw a duplicate-line covered exactly 50% by placed text", async () => {
    const draw = vi.spyOn(FakeContext.prototype, "fillText");
    const result = await renderDuplicate(50);
    expect(result.entries[0].textRect.w).toBe(20);
    expect(result.entries[1]).toMatchObject({ status: "skipped", warning: "duplicate-line" });
    expect(result.finalFallbacks).toBe(0);
    expect(draw).toHaveBeenCalledTimes(1);
  });

  it("skips final fallback when placed text covers 20% of the block", async () => {
    const draw = vi.spyOn(FakeContext.prototype, "fillText");
    const result = await renderDuplicate(28); // [28, 68] overlaps [60, 80] by 8 of 40 px.
    expect(result.entries[0].textRect).toMatchObject({ x: 60, w: 20 });
    expect(result.entries[1]).toMatchObject({ status: "skipped", warning: "duplicate-line" });
    expect(result.finalFallbacks).toBe(0);
    expect(draw).toHaveBeenCalledTimes(1);
  });

  it("draws the horizontal fit of a narrow vertical fallback as one centred line", async () => {
    vi.spyOn(dedupe, "dedupeTranslationEntries").mockReturnValueOnce({ entries: [], skipped: [] });
    const draw = vi.spyOn(FakeContext.prototype, "fillText");
    const narrow = { ...block, orientation: "v" as const, rect: { x: 50, y: 10, w: 40, h: 70 } };
    const entry = { ...normal, style: { ...normal.style, orientation: "v" as const },
      textRect: narrow.rect, translatedText: "好久不见" };
    const result = await renderEntries([entry], [narrow]);
    expect(result.entries[0]).toMatchObject({ status: "translated", warning: "final-fallback",
      lines: ["好久不见"], style: { orientation: "h", align: "center" } });
    expect(draw).toHaveBeenCalledTimes(1);
    expect(draw).toHaveBeenCalledWith("好久不见", 70, result.entries[0].textRect.y);
  });

  it("backs uncovered final text with opaque white even when erase permits drawing", async () => {
    vi.spyOn(dedupe, "dedupeTranslationEntries").mockReturnValueOnce({ entries: [], skipped: [] });
    const canDraw = vi.spyOn(erase, "canDrawAfterErase").mockReturnValue(true);
    const plate = vi.spyOn(erase, "drawErasePlate");
    const draw = vi.spyOn(FakeContext.prototype, "fillText");
    const result = await renderEntries([{ ...normal, translatedText: "Hi" }], [block], new Uint8ClampedArray(150 * 90 * 4).fill(199));
    expect(result.entries[0]).toMatchObject({ status: "translated", warning: "final-fallback" });
    expect(result).toMatchObject({ finalFallbacks: 1, forcedPlates: 1, maskPlates: 0, rectPlates: 1 });
    const { x, y, w, h } = result.entries[0].textRect;
    expect(plate.mock.calls[0].slice(1)).toEqual([150, 90, { x: x - 1, y: y - 1, w: expect.closeTo(w + 2), h: expect.closeTo(h + 2) }, [255, 255, 255], 1]);
    expect(plate.mock.invocationCallOrder[0]).toBeLessThan(draw.mock.invocationCallOrder[0]);
    expect(canDraw).not.toHaveBeenCalled();
  });

  it("falls back only once for two entries sharing a block with little text coverage", async () => {
    vi.spyOn(dedupe, "dedupeTranslationEntries").mockReturnValueOnce({ entries: [], skipped: [] });
    const draw = vi.spyOn(FakeContext.prototype, "fillText");
    const short = { ...normal, translatedText: "Hi" };
    const result = await renderEntries([short, { ...short, id: 43 }]);
    expect(result.finalFallbacks).toBe(1);
    expect(result.entries[0].warning).toBe("final-fallback");
    expect(result.entries[1].status).toBe("skipped");
    expect(draw).toHaveBeenCalledTimes(1);
  });

  it("excludes uncovered placeholders from the final fallback", async () => {
    const draw = vi.spyOn(FakeContext.prototype, "fillText");
    const result = await renderEntries([{ ...normal, translatedText: "illegible" }]);
    expect(result.entries[0]).toMatchObject({ status: "skipped", warning: "placeholder" });
    expect(result.finalFallbacks).toBe(0);
    expect(draw).not.toHaveBeenCalled();
  });

  async function renderFallback(width: number, skipped = true) {
    const other = { ...block, id: 1, rect: { ...rect, w: width } };
    const fallback = { ...normal, id: 43, blockId: 1, translatedText: "Hi", textRect: other.rect };
    vi.spyOn(dedupe, "dedupeTranslationEntries").mockReturnValueOnce({ entries: [normal], skipped: [] });
    const choose = vi.spyOn(dedupe, "chooseEraseResidualFallback").mockReturnValue(fallback);
    vi.spyOn(erase, "postEraseRecheck").mockImplementation((_, result, primary) => {
      result.mask[0] = 1;
      return { result: { ...result, skippedBlocks: [] }, skipped: skipped && primary.id === 0, retried: false, postEraseResidual: 0, postEraseResidualPixels: 0 };
    });
    const plate = vi.spyOn(erase, "drawErasePlate");
    const draw = vi.spyOn(FakeContext.prototype, "fillText");
    const result = await renderEntries([normal, fallback], [block, other], new Uint8ClampedArray(150 * 90 * 4).fill(199));
    return { result, choose, plate, draw };
  }

  it("keeps the original translation on an opaque white plate below 60% coverage", async () => {
    const { result, plate, draw } = await renderFallback(71);
    const entry = result.entries[0];
    expect(entry).toMatchObject({ status: "translated", warning: "erase-plate-forced", translatedText: normal.translatedText });
    expect(result.forcedPlates).toBe(1);
    const { x, y, w, h } = entry.textRect!;
    expect(plate.mock.calls[0].slice(1)).toEqual([150, 90, { x: x - 1, y: y - 1, w: expect.closeTo(w + 2), h: expect.closeTo(h + 2) }, [255, 255, 255], 1]);
    const offset = (Math.floor(y + h / 2) * 150 + Math.floor(x - 1)) * 4;
    expect([...plate.mock.calls[0][0].slice(offset, offset + 4)]).toEqual([255, 255, 255, 255]);
    expect(draw).toHaveBeenCalled();
  });

  it("selects the replacement at 60% block coverage but recovers the original outside its text", async () => {
    const { result, plate } = await renderFallback(72);
    expect(result.groups[0].entries[0].blockId).toBe(1);
    expect(result.entries[0]).toMatchObject({ status: "translated", warning: "final-fallback" });
    expect(result.entries[1].status).toBe("translated");
    expect(result.finalFallbacks).toBe(1);
    expect(result.forcedPlates).toBe(1);
    expect(plate).toHaveBeenCalledTimes(1);
  });

  it("does not select a fallback or force a plate after successful erase", async () => {
    const { result, choose, plate } = await renderFallback(71, false);
    expect(result.entries[0].status).toBe("translated");
    expect(result.forcedPlates).toBe(0);
    expect(choose).not.toHaveBeenCalled();
    expect(plate).not.toHaveBeenCalled();
  });

  it("accounts for a silent dedupe omission even without a skipped reason", async () => {
    vi.spyOn(dedupe, "dedupeTranslationEntries").mockReturnValueOnce({ entries: [], skipped: [] });
    const result = await renderEntries([normal]);
    expect(result.entries[0]).toMatchObject({ status: "translated", warning: "final-fallback" });
    expect(result.finalFallbacks).toBe(1);
    expect(JSON.parse(document.documentElement.dataset.mlDrops!)).toMatchObject({ dedupeSkipped: [0] });
  });

  it("renders an uncovered duplicate-line when its survivor fails erasure", async () => {
    const other = { ...block, id: 21 };
    const line = { ...normal, id: 43, blockId: 21, sourceText: "crosses my mind", translatedText: "Hello there!" };
    vi.spyOn(dedupe, "dedupeTranslationEntries").mockReturnValueOnce({
      entries: [normal], skipped: [{ entryId: line.id, blockId: 21, reason: "duplicate-line" }]
    });
    const draw = vi.spyOn(FakeContext.prototype, "fillText");
    const result = await renderEntries([normal, line], [block, other]);
    expect(result.entries[0].status).toBe("skipped");
    expect(result.entries[1]).toMatchObject({ status: "translated", warning: "duplicate-fallback" });
    expect(result.groups.at(-1)?.blockIds).toEqual([21]);
    expect(result.orphanGroups).toBe(1);
    expect(result.forcedPlates).toBe(1);
    expect(result.skippedBlocks).not.toContainEqual({ blockId: 21, reason: "duplicate-line" });
    expect(draw).toHaveBeenCalled();
  });

  it("keeps a duplicate-line skipped at exactly half its block area covered", async () => {
    const survivor = { ...block, rect: { ...rect, w: 60 } };
    const line = { ...normal, id: 43, blockId: 21, translatedText: "Bye" };
    vi.spyOn(dedupe, "dedupeTranslationEntries").mockReturnValueOnce({
      entries: [normal], skipped: [{ entryId: line.id, blockId: 21, reason: "duplicate-line" }]
    });
    vi.spyOn(erase, "canDrawAfterErase").mockReturnValue(true);
    const result = await renderEntries([normal, line], [survivor, { ...block, id: 21 }]);
    expect(result.entries[0].status).toBe("translated");
    expect(result.entries[1]).toMatchObject({ status: "skipped", warning: "duplicate-line" });
    expect(result.orphanGroups).toBe(0);
    expect(result.groups).toHaveLength(1);
  });

  it("renders an uncovered duplicate-fragment once and skips an overlapping fragment", async () => {
    const second = { ...normal, id: 43, blockId: 22, translatedText: "Different fragment" };
    vi.spyOn(dedupe, "dedupeTranslationEntries").mockReturnValueOnce({
      entries: [], skipped: [normal, second].map(({ id, blockId }) => ({ entryId: id, blockId, reason: "duplicate-fragment" }))
    });
    vi.spyOn(erase, "canDrawAfterErase").mockReturnValue(true);
    const result = await renderEntries([normal, second], [block, { ...block, id: 22 }]);
    expect(result.entries[0]).toMatchObject({ status: "translated", warning: "duplicate-fallback" });
    expect(result.entries[1]).toMatchObject({ status: "skipped", warning: "duplicate-fragment" });
    expect(result.orphanGroups).toBe(1);
    expect(result.forcedPlates).toBe(0);
    expect(result.groups).toHaveLength(1);
  });

  it("records a trimmed alternative on the same block as duplicate-region", async () => {
    vi.spyOn(erase, "canDrawAfterErase").mockReturnValue(true);
    const short = { ...normal, id: 7, translatedText: "Bye", sourceText: "TRAIN" };
    const result = await renderEntries([normal, short]);
    expect(result.entries[1]).toMatchObject({ id: 7, status: "skipped", warning: "duplicate-region" });
    expect(result.skippedBlocks).toContainEqual({ blockId: 0, reason: "duplicate-region" });
    expect(JSON.parse(document.documentElement.dataset.mlDrops!)).toMatchObject({ trimSkipped: [0], dedupeSkipped: [] });
  });

  it("leaves a normal translation in its group with no pre-render drops", async () => {
    const put = vi.spyOn(FakeContext.prototype, "putImageData");
    vi.spyOn(erase, "canDrawAfterErase").mockReturnValue(true);
    const result = await renderEntries([normal]);
    expect(result).toMatchObject({ rectPlates: 1, maskPlates: 0, finalFallbacks: 0 });
    expect(put.mock.calls[0][0].data.filter(value => value === 255)).toHaveLength(rect.w * rect.h * 4);
    expect(result.entries[0].translatedText).toBe(normal.translatedText);
    expect(JSON.parse(document.documentElement.dataset.mlGroup!).grouped).toEqual([0]);
    expect(JSON.parse(document.documentElement.dataset.mlDrops!)).toEqual({
      placeholder: [], missingBlock: [], dedupeSkipped: [], trimSkipped: [], creditLine: [], smallLabel: []
    });
  });
});

describe("single canvas page overlays", () => {
  it("creates exactly one canvas for a rendered page", async () => {
    const host = new OverlayHost(globals.document as FakeDocument as never);
    const root = await render(host);
    expect(root.children).toHaveLength(1);
    expect(root.children[0].children).toHaveLength(1);
    expect(root.children[0].children[0]).toMatchObject({ className: "manga-layer" });
  });

  it("does not increase the canvas count when rendering the page twice", async () => {
    const host = new OverlayHost(globals.document as FakeDocument as never);
    const root = await render(host);
    await render(host);
    expect(root.children).toHaveLength(1);
    expect(root.children[0].children).toHaveLength(1);
  });

  it("toggles visibility on the single page canvas", async () => {
    const host = new OverlayHost(globals.document as FakeDocument as never);
    const root = await render(host);
    const canvas = root.children[0].children[0];
    host.setTranslationVisible("page-1", false);
    expect(canvas.hidden).toBe(true);
    host.setTranslationVisible("page-1", true);
    expect(canvas.hidden).toBe(false);
  });
});
