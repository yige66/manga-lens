import type { ImageDataLike } from "../detect/detect.js";
import type { EntryStyle, TextBlock } from "../shared/contracts.js";

export const MIN_ENTRY_FONT_SIZE = 10;
export const MIN_ENTRY_CONTRAST = 4.5;

export interface StyleAnalyzeOptions {
  fontFamily?: EntryStyle["fontFamily"];
  weight?: EntryStyle["weight"];
  fill?: string | "transparent";
  color?: string;
}

interface Rgb { r: number; g: number; b: number; }

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));
const luma = (color: Rgb): number => color.r * 0.299 + color.g * 0.587 + color.b * 0.114;
const distance = (a: Rgb, b: Rgb): number => Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b);
const toHex = (color: Rgb): string => `#${[color.r, color.g, color.b].map((value) => Math.round(clamp(value, 0, 255)).toString(16).padStart(2, "0")).join("")}`;
const median = (values: number[]): number => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const medianColor = (values: Rgb[], fallback: Rgb): Rgb => values.length ? { r: median(values.map((value) => value.r)), g: median(values.map((value) => value.g)), b: median(values.map((value) => value.b)) } : fallback;

export function analyzeStyle(imageData: ImageDataLike, block: TextBlock, options: StyleAnalyzeOptions = {}): EntryStyle {
  const x0 = clamp(Math.floor(block.rect.x), 0, imageData.width);
  const y0 = clamp(Math.floor(block.rect.y), 0, imageData.height);
  const x1 = clamp(Math.ceil(block.rect.x + block.rect.w), x0, imageData.width);
  const y1 = clamp(Math.ceil(block.rect.y + block.rect.h), y0, imageData.height);
  const threshold = block.inverted ? 80 : 175;
  const pixels: Rgb[][] = Array.from({ length: Math.max(0, y1 - y0) }, () => []);
  const ink = new Uint8Array(Math.max(0, x1 - x0) * Math.max(0, y1 - y0));
  const all: Rgb[] = [];
  const inkPixels: Rgb[] = [];
  const paperPixels: Rgb[] = [];
  const width = x1 - x0;
  const height = y1 - y0;
  for (let y = y0; y < y1; y++) {
    const row: Rgb[] = [];
    for (let x = x0; x < x1; x++) {
      const pixel = readRgb(imageData, x, y);
      row.push(pixel); all.push(pixel);
      const isInk = isInkPixel(pixel, threshold, block.inverted);
      ink[(y - y0) * width + (x - x0)] = isInk ? 1 : 0;
      (isInk ? inkPixels : paperPixels).push(pixel);
    }
    pixels[y - y0] = row;
  }
  const paperFallback = parseHex(block.background) ?? (block.inverted ? { r: 24, g: 24, b: 24 } : { r: 240, g: 240, b: 240 });
  const inkFallback = parseHex(block.foreground) ?? (block.inverted ? { r: 240, g: 240, b: 240 } : { r: 24, g: 24, b: 24 });
  const fillColor = medianColor(paperPixels, paperFallback);
  const inkColor = medianColor(inkPixels, inkFallback);
  const outline = detectOutline(pixels, ink, width, height, fillColor, inkColor);
  const orientation = options.fontFamily ? block.orientation === "v" ? "v" : "h" : inferOrientation(block);
  const lineCount = Math.max(1, block.lineCount || block.sourceLines.length || 1);
  const fontSize = clamp(Math.floor(block.rect.h / lineCount * (orientation === "v" ? 0.78 : 0.82)), MIN_ENTRY_FONT_SIZE, 26);
  const density = all.length ? inkPixels.length / all.length : 0;
  const weight = options.weight ?? (density > 0.28 ? 700 : density > 0.14 ? 600 : 400);
  const style: EntryStyle = {
    orientation,
    color: options.color ?? toHex(inkColor),
    fill: options.fill ?? toHex(fillColor),
    outline: outline.width,
    outlineColor: outline.color ? toHex(outline.color) : undefined,
    shadow: outline.width > 0 ? Math.min(2, outline.width) : undefined,
    shadowColor: outline.color ? toHex(outline.color) : undefined,
    weight,
    fontFamily: options.fontFamily ?? inferFontFamily(pixels, ink, width, height),
    fontSize,
    lineHeight: 1.18,
    align: "center",
    lineCount,
    inferred: options.fontFamily === undefined && options.weight === undefined && options.fill === undefined && options.color === undefined,
    slant: 0
  };
  return constrainEntryStyle(style);
}

export function mergeStyle(analyzed: EntryStyle, provided: EntryStyle | undefined): EntryStyle {
  const merged = !provided || provided.inferred
    ? { ...analyzed, inferred: true }
    : { ...analyzed, ...provided, lineCount: provided.lineCount || analyzed.lineCount, inferred: false, slant: provided.slant ?? analyzed.slant };
  return constrainEntryStyle(merged);
}

export function constrainEntryStyle(style: EntryStyle): EntryStyle {
  style.fontSize = Number.isFinite(style.fontSize) ? Math.max(MIN_ENTRY_FONT_SIZE, style.fontSize) : MIN_ENTRY_FONT_SIZE;
  const foreground = parseHex(style.color);
  const background = parseHex(style.fill === "transparent" ? "#ffffff" : style.fill);
  if (!foreground || !background) return style;
  const currentContrast = contrastRatio(foreground, background);
  if (currentContrast >= MIN_ENTRY_CONTRAST) return style;
  const candidates = [parseHex("#111111"), parseHex("#ffffff")].filter((candidate): candidate is Rgb => Boolean(candidate));
  const replacement = candidates.reduce((best, candidate) => contrastRatio(candidate, background) > contrastRatio(best, background) ? candidate : best, candidates[0]);
  if (contrastRatio(replacement, background) > currentContrast) style.color = toHex(replacement);
  return style;
}

function contrastRatio(left: Rgb, right: Rgb): number {
  const leftLuma = relativeLuma(left);
  const rightLuma = relativeLuma(right);
  return (Math.max(leftLuma, rightLuma) + 0.05) / (Math.min(leftLuma, rightLuma) + 0.05);
}

function relativeLuma(color: Rgb): number {
  const channel = (value: number): number => {
    const normalized = value / 255;
    return normalized <= 0.03928 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
  };
  return channel(color.r) * 0.2126 + channel(color.g) * 0.7152 + channel(color.b) * 0.0722;
}

function readRgb(imageData: ImageDataLike, x: number, y: number): Rgb {
  const index = (y * imageData.width + x) * 4;
  return { r: imageData.data[index] ?? 0, g: imageData.data[index + 1] ?? 0, b: imageData.data[index + 2] ?? 0 };
}

function isInkPixel(pixel: Rgb, threshold: number, inverted: boolean): boolean {
  return inverted ? luma(pixel) > threshold : luma(pixel) < threshold;
}

function inferOrientation(block: TextBlock): "h" | "v" {
  if (block.orientation === "v") return "v";
  if (block.orientation === "h") return "h";
  return block.rect.h > block.rect.w * 2 ? "v" : "h";
}

function inferFontFamily(pixels: Rgb[][], ink: Uint8Array, width: number, height: number): EntryStyle["fontFamily"] {
  if (!ink.some(Boolean)) return "system";
  let edgeInk = 0;
  let interiorInk = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (ink[y * width + x]) {
    if (x === 0 || y === 0 || x === width - 1 || y === height - 1) edgeInk++; else interiorInk++;
  }
  if (edgeInk > interiorInk * 0.6) return "rounded";
  const horizontalVariance = rowInkVariance(ink, width, height);
  return horizontalVariance > 0.45 ? "handwritten" : "sans";
}

function rowInkVariance(ink: Uint8Array, width: number, height: number): number {
  const counts: number[] = [];
  for (let y = 0; y < height; y++) { let count = 0; for (let x = 0; x < width; x++) count += ink[y * width + x]; counts.push(count); }
  const mean = counts.reduce((sum, value) => sum + value, 0) / Math.max(1, counts.length);
  return mean ? Math.sqrt(counts.reduce((sum, value) => sum + (value - mean) ** 2, 0) / counts.length) / mean : 0;
}

function estimateSlant(ink: Uint8Array, width: number, height: number): number {
  const points: Array<{ y: number; x: number }> = [];
  for (let y = 0; y < height; y++) {
    let sum = 0, count = 0;
    for (let x = 0; x < width; x++) if (ink[y * width + x]) { sum += x; count++; }
    if (count) points.push({ y, x: sum / count });
  }
  if (points.length < 2 || height < 2) return 0;
  const first = points[0]; const last = points[points.length - 1];
  return clamp(Math.atan2(last.x - first.x, Math.max(1, last.y - first.y)) * 180 / Math.PI, -20, 20);
}

function detectOutline(pixels: Rgb[][], ink: Uint8Array, width: number, height: number, fill: Rgb, foreground: Rgb): { width: number; color?: Rgb } {
  const boundary: Rgb[] = [];
  const interior: Rgb[] = [];
  const at = (x: number, y: number): number => x >= 0 && y >= 0 && x < width && y < height ? ink[y * width + x] : 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (ink[y * width + x]) {
    const edge = at(x - 1, y) === 0 || at(x + 1, y) === 0 || at(x, y - 1) === 0 || at(x, y + 1) === 0;
    (edge ? boundary : interior).push(pixels[y][x]);
  }
  const boundaryColor = medianColor(boundary, foreground);
  const interiorColor = medianColor(interior, foreground);
  if (boundary.length === 0 || interior.length === 0 || distance(boundaryColor, interiorColor) < 28 || distance(boundaryColor, fill) < 20) return { width: 0 };
  return { width: 1, color: boundaryColor };
}

function parseHex(value: string | "transparent" | undefined): Rgb | undefined {
  if (!value || value === "transparent") return undefined;
  const match = value.trim().match(/^#([0-9a-f]{6})$/i);
  if (!match) return undefined;
  return { r: Number.parseInt(match[1].slice(0, 2), 16), g: Number.parseInt(match[1].slice(2, 4), 16), b: Number.parseInt(match[1].slice(4, 6), 16) };
}

function normalizeSlant(value: number): number {
  if (!Number.isFinite(value) || Math.abs(value) < 10) return 0;
  return Math.max(-20, Math.min(20, value));
}
