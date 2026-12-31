import type { DetectOptions, NaturalSize, Rect, TextBlock } from "../shared/contracts.js";
import { normalizedBox } from "../content/geometry.js";

export interface ImageDataLike { data: Uint8ClampedArray | Uint8Array; width: number; height: number; }
export type { DetectOptions } from "../shared/contracts.js";
type BubbleReason = "area" | "aspect" | "fill" | "overlap" | "darkRatio" | "noTextLines";
type BubbleMetrics = {
  area: number; w: number; h: number; fill: number; darkRatio: number; lines: number;
};
type BubbleSample = BubbleMetrics & { accepted: boolean; reason: BubbleReason | null };
type RejectedBubble = BubbleMetrics & { reason: BubbleReason };
export interface DetectResult {
  blocks: TextBlock[]; scale: number; ms: number; bubbleCandidates?: number; bubbleAccepted?: number;
  bubbleDiagnostics?: { brightComponents: number; top: BubbleSample[]; topRejected: RejectedBubble[]; accepted: number };
}
export const DEFAULT_DETECT_TIMEOUT_MS = 25_000;

export class DetectTimeoutError extends Error {
  readonly code = "DETECT_TIMEOUT";

  constructor(timeoutMs: number) {
    super(`DETECT_TIMEOUT: detection exceeded ${timeoutMs}ms`);
    this.name = "DetectTimeoutError";
  }
}

type Component = { x0: number; x1: number; y0: number; y1: number; area: number; label: number };
type Line = { x0: number; y0: number; x1: number; y1: number; heights: number[]; inverted: boolean };
type Candidate = { x: number; y: number; w: number; h: number; n: number; inv: boolean };
type BudgetCheck = () => void;

export function detectBlocks(imageData: ImageDataLike, options: DetectOptions = {}): DetectResult {
  const started = performance.now();
  const timeoutMs = Math.max(0, options.timeoutMs ?? DEFAULT_DETECT_TIMEOUT_MS);
  const budget = createBudget(timeoutMs);
  budget();
  const natural: NaturalSize = { width: imageData.width, height: imageData.height };
  const automaticScale = Math.min(1, Math.sqrt((options.maxDetectionPixels ?? 1_500_000) / Math.max(1, natural.width * natural.height)), 4096 / natural.width, 4096 / natural.height);
  const scale = Math.min(1, Math.max(0.01, options.scale ?? automaticScale));
  const sample = scale === 1 ? imageData : resizeNearest(imageData, Math.max(1, Math.round(natural.width * scale)), Math.max(1, Math.round(natural.height * scale)), budget);
  const gray = grayscale(sample, budget);
  const light = detectPass(gray, sample.width, sample.height, true, budget);
  const dark = detectPass(gray, sample.width, sample.height, false, budget);
  const candidates = [...dark, ...light].map((candidate) => {
    budget();
    return { ...candidate, x: candidate.x / scale, y: candidate.y / scale, w: candidate.w / scale, h: candidate.h / scale };
  });
  const blocks: TextBlock[] = mergeCandidates(candidates, natural, budget).map((candidate, index) => {
    budget();
    const rect: Rect = { x: Math.max(0, Math.round(candidate.x)), y: Math.max(0, Math.round(candidate.y)), w: Math.max(1, Math.round(candidate.w)), h: Math.max(1, Math.round(candidate.h)) };
    const inv = candidate.inv;
    return {
      id: index,
      rect,
      layoutRect: { ...rect },
      anchorRect: { ...rect },
      normalizedBox: normalizedBox(rect, natural),
      orientation: "unknown" as const,
      sourceText: "",
      sourceLines: [],
      strokeMask: { bounds: rect, encoding: "none" as const, threshold: inv ? 205 : 130, dilationPx: 0 },
      foreground: inv ? "#ffffff" : "#000000",
      background: inv ? "#000000" : "#ffffff",
      confidence: Math.min(0.98, 0.55 + Math.min(0.35, candidate.n * 0.05)),
      inverted: inv,
      lineCount: candidate.n,
      manual: false
    } satisfies TextBlock;
  });
  blocks.sort((a, b) => (Math.floor(a.rect.y / 60) - Math.floor(b.rect.y / 60)) || (b.rect.x - a.rect.x));
  blocks.forEach((block, index) => { budget(); block.id = index; });
  const bubbles = appendWhiteBubbles(gray, sample.width, sample.height, scale, natural, blocks, budget);
  return { blocks, ...bubbles, scale, ms: performance.now() - started };
}

function appendWhiteBubbles(gray: Uint8Array, width: number, height: number, scale: number, natural: NaturalSize, blocks: TextBlock[], budget: BudgetCheck) {
  const mask = new Uint8Array(gray.length);
  for (let i = 0; i < gray.length; i++) {
    budget();
    if (gray[i] >= 0.72 * 255) mask[i] = 1;
  }
  const originalCount = blocks.length;
  let bubbleCandidates = 0;
  const toRect = (x0: number, y0: number, x1: number, y1: number): Rect => {
    const x = Math.round(x0 / scale), y = Math.round(y0 / scale);
    return { x, y, w: Math.min(natural.width, Math.round((x1 + 1) / scale)) - x, h: Math.min(natural.height, Math.round((y1 + 1) / scale)) - y };
  };
  const labels = new Uint32Array(gray.length);
  const components = connectedComponents(mask, width, height, budget, labels);
  // Select the diagnostic sample without changing detection order or sorting the whole page.
  const largest: Component[] = [];
  for (const component of components) {
    budget();
    if (largest.length === 5 && component.area <= largest[4].area) continue;
    largest.push(component);
    largest.sort((a, b) => b.area - a.area);
    if (largest.length > 5) largest.pop();
  }
  const samples: BubbleSample[] = [];
  const topRejected: RejectedBubble[] = [];
  for (const component of components) {
    budget();
    const { x0, x1, y0, y1, area } = component;
    const w = x1 - x0 + 1, h = y1 - y0 + 1;
    const naturalArea = area / (scale * scale);
    const fill = area / (w * h);
    const lineCandidate = naturalArea >= 3000 && naturalArea <= 90000 && w / h >= 0.5 && w / h <= 2.2;
    const legacyShape = w / h <= 2 && fill >= 0.45;
    let reason: BubbleReason | null = null;
    if (naturalArea < 800 || naturalArea > 90000) reason = "area";
    else if (w / h < 0.5 || (w / h > 2 && !lineCandidate)) reason = "aspect";
    else if (fill < 0.45 && !lineCandidate) reason = "fill";
    const rank = largest.indexOf(component);
    if (reason && rank < 0) continue;
    if (!reason) bubbleCandidates++;
    const rect = toRect(x0, y0, x1, y1);
    // An existing text block can be much smaller than its enclosing balloon.
    if (!reason && blocks.some(({ rect: other }) => {
      budget();
      const dx = overlap(rect.x, rect.x + rect.w, other.x, other.x + other.w);
      const dy = overlap(rect.y, rect.y + rect.h, other.y, other.y + other.h);
      return dx * dy > 0.5 * Math.min(rect.w * rect.h, other.w * other.h);
    })) reason = "overlap";
    // Count only ink inside the bright contour, tolerating a ragged 3px fringe.
    let interior = 0, dark = 0, lines = 0;
    let inBand = false;
    let left = x1, right = x0, top = y1, bottom = y0;
    const fringe = Math.round(3 * scale);
    for (let y = y0; y <= y1; y++) {
      budget();
      const row = y * width;
      let start = x0, end = x1;
      while (start <= end && labels[row + start] !== component.label) start++;
      while (end >= start && labels[row + end] !== component.label) end--;
      interior += end - start + 1;
      if (y < y0 + fringe || y > y1 - fringe) continue;
      const beforeRow = dark;
      for (let x = start + fringe; x <= end - fringe; x++) {
        budget();
        if (gray[row + x] >= 130) continue;
        dark++;
        left = Math.min(left, x); right = Math.max(right, x);
        top = Math.min(top, y); bottom = Math.max(bottom, y);
      }
      // Count band starts, not every pixel row in a thick stroke.
      const qualifies = dark - beforeRow >= 0.08 * (end - start + 1);
      if (qualifies && !inBand) lines++;
      inBand = qualifies;
    }
    const textLikelihood = dark / interior;
    const legacyMatch = legacyShape && textLikelihood >= 0.03 && textLikelihood <= 0.35;
    const lineMatch = lineCandidate && lines >= 2 && textLikelihood >= 0.02 && textLikelihood <= 0.32;
    if (!reason && !legacyMatch && !lineMatch) reason = lines < 2 ? "noTextLines" : "darkRatio";
    const metrics = { area: naturalArea, w: rect.w, h: rect.h, fill, darkRatio: textLikelihood, lines };
    if (rank >= 0) samples[rank] = { ...metrics, accepted: !reason, reason };
    if (reason) {
      // Rank near misses independently of the five largest bright regions.
      if (reason === "overlap" || reason === "noTextLines" || reason === "darkRatio") {
        topRejected.push({ ...metrics, reason });
        topRejected.sort((a, b) => b.area - a.area);
        if (topRejected.length > 5) topRejected.pop();
      }
      continue;
    }
    // Keep the full detection box, but group and refine the ink, not the dark corners.
    const layoutRect = toRect(left, top, right, bottom);
    blocks.push({
      id: blocks.length, rect, layoutRect, anchorRect: { ...layoutRect }, normalizedBox: normalizedBox(rect, natural),
      source: "bubble", orientation: "unknown", sourceText: "", sourceLines: [], textLikelihood,
      strokeMask: { bounds: rect, encoding: "none", threshold: 130, dilationPx: 0 },
      foreground: "#000000", background: "#ffffff", confidence: 0.6, inverted: false, lineCount: 1, manual: false
    });
  }
  const bubbleAccepted = blocks.length - originalCount;
  return { bubbleCandidates, bubbleAccepted, bubbleDiagnostics: { brightComponents: components.length, top: samples, topRejected, accepted: bubbleAccepted } };
}

// The detector runs on the page thread, so the deadline must be checked cooperatively inside its synchronous loops.
function createBudget(timeoutMs: number): BudgetCheck {
  const deadline = performance.now() + timeoutMs;
  let checks = 0;
  return () => {
    if ((checks++ & 0x3ff) !== 0) return;
    if (performance.now() >= deadline) throw new DetectTimeoutError(timeoutMs);
  };
}

function grayscale(imageData: ImageDataLike, budget: BudgetCheck): Uint8Array {
  const out = new Uint8Array(imageData.width * imageData.height);
  for (let i = 0, p = 0; i < out.length; i++, p += imageData.data.length === out.length ? 1 : 4) {
    budget();
    if (imageData.data.length === out.length) out[i] = imageData.data[p];
    else out[i] = Math.round(0.299 * imageData.data[p] + 0.587 * imageData.data[p + 1] + 0.114 * imageData.data[p + 2]);
  }
  return out;
}

function resizeNearest(imageData: ImageDataLike, width: number, height: number, budget: BudgetCheck): ImageDataLike {
  const channels = imageData.data.length === imageData.width * imageData.height ? 1 : 4;
  const output = new Uint8ClampedArray(width * height * channels);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    budget();
    const sx = Math.min(imageData.width - 1, Math.floor(x * imageData.width / width));
    const sy = Math.min(imageData.height - 1, Math.floor(y * imageData.height / height));
    const source = (sy * imageData.width + sx) * channels;
    const target = (y * width + x) * channels;
    for (let c = 0; c < channels; c++) output[target + c] = imageData.data[source + c];
  }
  return { data: output, width, height };
}

function detectPass(gray: Uint8Array, width: number, height: number, inverted: boolean, budget: BudgetCheck): Candidate[] {
  const mask = new Uint8Array(width * height);
  const threshold = inverted ? 205 : 130;
  for (let i = 0; i < mask.length; i++) { budget(); mask[i] = inverted ? (gray[i] > threshold ? 1 : 0) : (gray[i] < threshold ? 1 : 0); }
  const components = connectedComponents(mask, width, height, budget).filter((component) => {
    budget();
    const bw = component.x1 - component.x0 + 1; const bh = component.y1 - component.y0 + 1;
    return bh >= 4 && bh <= 46 && bw >= 2 && bw <= 60 && component.area >= 8;
  });
  const lines: Line[] = [];
  for (const component of components.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0)) {
    budget();
    const h = component.y1 - component.y0 + 1;
    const line = lines.find((candidate) => {
      budget();
      const overlap = Math.min(component.y1, candidate.y1) - Math.max(component.y0, candidate.y0);
      if (overlap <= 0.5 * Math.min(h, candidate.y1 - candidate.y0 + 1)) return false;
      const gap = component.x0 - candidate.x1;
      const span = Math.max(h, candidate.y1 - candidate.y0 + 1);
      return gap <= 1.25 * span && gap >= -1.8 * span;
    });
    if (line) { line.x0 = Math.min(line.x0, component.x0); line.y0 = Math.min(line.y0, component.y0); line.x1 = Math.max(line.x1, component.x1); line.y1 = Math.max(line.y1, component.y1); line.heights.push(h); }
    else lines.push({ x0: component.x0, y0: component.y0, x1: component.x1, y1: component.y1, heights: [h], inverted });
  }
  return lines.flatMap((line) => {
    budget();
    const w = line.x1 - line.x0 + 1; const h = line.y1 - line.y0 + 1;
    const mean = line.heights.reduce((sum, value) => sum + value, 0) / line.heights.length;
    const std = Math.sqrt(line.heights.reduce((sum, value) => sum + (value - mean) ** 2, 0) / line.heights.length);
    if (line.heights.length < 2 || w < 18 || h > 58 || std > 0.7 * Math.max(mean, 1)) return [];
    const ex0 = Math.max(0, line.x0 - 6); const ey0 = Math.max(0, line.y0 - 6); const ex1 = Math.min(width - 1, line.x1 + 6); const ey1 = Math.min(height - 1, line.y1 + 6);
    let bright = 0; let count = 0;
    for (let y = ey0; y <= ey1; y++) for (let x = ex0; x <= ex1; x++) { budget(); bright += gray[y * width + x] > 160 ? 1 : 0; count++; }
    const ratio = count ? bright / count : 0;
    if ((!inverted && ratio < 0.5) || (inverted && ratio > 0.42)) return [];
    return [{ x: line.x0, y: line.y0, w, h, n: line.heights.length, inv: inverted }];
  });
}

function connectedComponents(mask: Uint8Array, width: number, height: number, budget: BudgetCheck, labels?: Uint32Array): Component[] {
  const parent: number[] = []; const runs: Array<{ id: number; y: number; x0: number; x1: number }> = [];
  const find = (id: number): number => { while (parent[id] !== id) { budget(); parent[id] = parent[parent[id]]; id = parent[id]; } return id; };
  let previous: Array<{ x0: number; x1: number; id: number }> = [];
  for (let y = 0; y < height; y++) {
    budget();
    const current: Array<{ x0: number; x1: number; id: number }> = [];
    let x = 0;
    while (x < width) {
      budget();
      while (x < width && mask[y * width + x] === 0) { budget(); x++; }
      if (x >= width) break;
      const x0 = x; while (x + 1 < width && mask[y * width + x + 1] !== 0) { budget(); x++; }
      const x1 = x; const id = parent.length; parent.push(id); runs.push({ id, y, x0, x1 }); current.push({ x0, x1, id }); x++;
    }
    let i = 0; let j = 0;
    while (i < previous.length && j < current.length) {
      budget();
      const a = previous[i]; const b = current[j];
      if (a.x0 <= b.x1 && b.x0 <= a.x1) { const ra = find(a.id); const rb = find(b.id); if (ra !== rb) parent[rb] = ra; }
      if (a.x1 < b.x1) i++; else j++;
    }
    previous = current;
  }
  const stats = new Map<number, Component>();
  for (const run of runs) {
    budget();
    const root = find(run.id); const current = stats.get(root);
    // Only the bubble pass needs pixel membership to exclude nearby hatching.
    if (labels) labels.fill(root + 1, run.y * width + run.x0, run.y * width + run.x1 + 1);
    if (!current) stats.set(root, { x0: run.x0, x1: run.x1, y0: run.y, y1: run.y, area: run.x1 - run.x0 + 1, label: root + 1 });
    else { current.x0 = Math.min(current.x0, run.x0); current.x1 = Math.max(current.x1, run.x1); current.y0 = Math.min(current.y0, run.y); current.y1 = Math.max(current.y1, run.y); current.area += run.x1 - run.x0 + 1; }
  }
  return [...stats.values()];
}

function mergeCandidates(candidates: Candidate[], natural: NaturalSize, budget: BudgetCheck): Candidate[] {
  const merged: Candidate[] = [];
  for (const candidate of candidates.sort((a, b) => a.y - b.y || a.x - b.x)) {
    budget();
    const current = merged.find((block) => { budget(); return candidate.y - (block.y + block.h) <= 1.6 * Math.max(candidate.h, 10) && overlap(candidate.x, candidate.x + candidate.w, block.x, block.x + block.w) >= 0.25 * Math.min(candidate.w, block.w); });
    if (current) { const right = Math.max(current.x + current.w, candidate.x + candidate.w); const bottom = Math.max(current.y + current.h, candidate.y + candidate.h); current.x = Math.min(current.x, candidate.x); current.y = Math.min(current.y, candidate.y); current.w = right - current.x; current.h = bottom - current.y; current.n += candidate.n; current.inv = current.inv && candidate.inv; }
    else merged.push({ ...candidate });
  }
  return merged.filter((candidate) => { budget(); return candidate.w * candidate.h > 400 && candidate.x < natural.width && candidate.y < natural.height; });
}

function overlap(a0: number, a1: number, b0: number, b1: number): number { return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0)); }
