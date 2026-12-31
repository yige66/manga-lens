import type { ImageDataLike } from "../detect/detect.js";
import type { Rect, TextBlock } from "../shared/contracts.js";
import { unionRect } from "./groups.js";

interface Mark extends Rect {
  cx: number;
  cy: number;
  pixels: number[];
}

export interface LetteringRegion {
  rect: Rect;
  fill: [number, number, number];
  weight: 400 | 500 | 600 | 700;
  angle: number;
  /** A single row of large light glyphs, not a white caption panel. */
  display?: boolean;
  /** Source page offsets for patches of matching screen tone. */
  samples?: Map<number, number>;
  /** Page offsets, including the anti-aliased edges but not neighbouring artwork. */
  mask: Set<number>;
}

function contains(rect: Rect, x: number, y: number): boolean {
  return x >= rect.x && x < rect.x + rect.w && y >= rect.y && y < rect.y + rect.h;
}

/** A short interjection may not supply enough letters for a cluster. Exclude
 * straight panel rules that continue past both sides of the reported box. */
export function insidePanel(image: ImageDataLike, rect: Rect): Rect {
  if (rect.w < 12 || rect.h < 12 || rect.w * rect.h > 500_000) return rect;
  const dark = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= image.width || y >= image.height) return false;
    const p = (y * image.width + x) * 4;
    return image.data[p] + image.data[p + 1] + image.data[p + 2] < 360;
  };
  const span = (vertical: boolean, start: number, size: number, cross: number, length: number) => {
    let min = start, max = start + size;
    const ink = (a: number, b: number) => vertical ? dark(a, b) : dark(b, a);
    for (let a = Math.ceil(start); a < start + size; a++) {
      const first = Math.floor(cross) - 3, last = Math.ceil(cross + length) + 2;
      if (!ink(a, first) || !ink(a, last)) continue;
      let b = first;
      while (b <= last && ink(a, b)) b++;
      if (b <= last) continue;
      if (a < start + size / 2) min = a + 5;
      else max = Math.min(max, a - 4);
    }
    return max - min >= 8 ? [min, max - min] : [start, size];
  };
  const [x, w] = span(true, rect.x, rect.w, rect.y, rect.h);
  const [y, h] = span(false, rect.y, rect.h, rect.x, rect.w);
  return x === rect.x && y === rect.y && w === rect.w && h === rect.h ? rect : { x, y, w, h };
}

/** Overlapping margins are not evidence that two replies share a balloon.
 * Split at the midpoint of the overlap, independently of the painting order.
 * Leave nested detector fragments to the transcription deduplicator. */
export function partitionRegion(rect: Rect, neighbours: readonly Rect[]): Rect {
  let left = rect.x, top = rect.y, right = left + rect.w, bottom = top + rect.h;
  for (const other of neighbours) {
    const x = Math.max(rect.x, other.x), y = Math.max(rect.y, other.y);
    const w = Math.min(rect.x + rect.w, other.x + other.w) - x;
    const h = Math.min(rect.y + rect.h, other.y + other.h) - y;
    if (w <= 0 || h <= 0) continue;
    const horizontal = w / Math.min(rect.w, other.w);
    const vertical = h / Math.min(rect.h, other.h);
    if (Math.min(horizontal, vertical) >= 0.6) continue;
    if (horizontal <= vertical) {
      if (rect.x < other.x) right = Math.min(right, Math.floor(x + w / 2) - 1);
      else left = Math.max(left, Math.ceil(x + w / 2) + 1);
    } else {
      if (rect.y < other.y) bottom = Math.min(bottom, Math.floor(y + h / 2) - 1);
      else top = Math.max(top, Math.ceil(y + h / 2) + 1);
    }
  }
  return { x: left, y: top, w: Math.max(0, right - left), h: Math.max(0, bottom - top) };
}

/** A single row's baseline, not the slope of a multi-line block or an isolated stroke. */
function baselineAngle(marks: Mark[], height: number): number {
  const letters = marks.filter(mark => mark.h > height * 0.7 && mark.h < height * 1.4);
  if (letters.length < 4) return 0;
  const cx = letters.reduce((sum, m) => sum + m.cx, 0) / letters.length;
  const cy = letters.reduce((sum, m) => sum + m.cy, 0) / letters.length;
  let xx = 0, xy = 0;
  for (const mark of letters) {
    xx += (mark.cx - cx) ** 2;
    xy += (mark.cx - cx) * (mark.cy - cy);
  }
  if (xx < letters.length * height * height) return 0;
  const slope = xy / xx;
  if (letters.some(m => Math.abs(m.cy - cy - (m.cx - cx) * slope) > height * 0.3)) return 0;
  const angle = Math.atan(slope) * 180 / Math.PI;
  return Math.abs(angle) >= 4 && Math.abs(angle) <= 25 ? angle : 0;
}

/** Touching letters on an illustration can share a component with a contour.
 * Project the ink at several slopes and keep only the densest continuous row. */
function soundBand(source: ImageDataLike, rect: Rect, peak: number): LetteringRegion | undefined {
  const { x, y, w, h } = rect;
  const ink: number[] = [];
  for (let j = Math.ceil(y); j < y + h; j++) for (let i = Math.ceil(x); i < x + w; i++) {
    const p = j * source.width + i;
    if (source.data[4 * p] + source.data[4 * p + 1] + source.data[4 * p + 2] < 465) ink.push(p);
  }
  if (ink.length < w * 2 || ink.length > w * h * 0.55) return;
  const row = (p: number, s: number) => Math.round(Math.floor(p / source.width) - y - s * (p % source.width - x - w / 2)) + Math.ceil(w);
  let best = 0, slope = 0;
  let bins = new Uint16Array(0);
  for (let step = -22; step <= 22; step++) {
    const counts = new Uint16Array(Math.ceil(h + 2 * w) + 2);
    for (const p of ink) counts[row(p, step / 40)]++;
    const score = counts.reduce((sum, n) => sum + n * n, 0);
    if (score > best) { best = score; bins = counts; slope = step / 40; }
  }
  let start = bins.indexOf(Math.max(...bins)), end = start;
  while (bins[start - 1] >= w * 0.16) start--;
  while (bins[end + 1] >= w * 0.16) end++;
  if (end - start < 5 || end - start > h * 0.82) return;
  const mask = new Set<number>();
  for (const p of ink) {
    const k = row(p, slope);
    if (k < start - 1 || k > end + 1) continue;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (contains(rect, p % source.width + dx, Math.floor(p / source.width) + dy))
        mask.add(p + dy * source.width + dx);
    }
  }
  return { rect, mask, fill: [peak, peak, peak], weight: 700, angle: Math.atan(slope) * 180 / Math.PI };
}

/** Replace a small outlined dot and its counter together. Match the rim
 * against a nearby paper patch and veto any patch containing dark artwork. */
function repairDots(source: ImageDataLike, marks: Mark[], dots: number) {
  const samples = new Map<number, number>();
  const { data, width, height } = source;
  const gray = (p: number) => (data[p * 4] + data[p * 4 + 1] + data[p * 4 + 2]) / 3;
  for (const mark of marks.slice().sort((a, b) => b.cy - a.cy).slice(0, dots)) {
    const { x, y, w, h } = mark;
    if (w < 4 || h < 4 || Math.max(w, h) > 16 || Math.abs(w - h) > 3 ||
        x < 2 || y < 2 || x + w + 2 > width || y + h + 2 > height) continue;
    let best = 28, shift = 0;
    for (let d = w + 4; d <= w + 12; d++) for (const dx of [-d, d]) {
      if (x + dx < 2 || x + dx + w + 2 > width) continue;
      let error = 0, count = 0, clean = true;
      for (let j = -2; clean && j < h + 2; j++) for (let i = -2; i < w + 2; i++) {
        const p = (y + j) * width + x + i;
        if (gray(p + dx) < 175 || data[(p + dx) * 4 + 3] !== 255) { clean = false; break; }
        if (i === -2 || i === w + 1 || j === -2 || j === h + 1) {
          error += Math.abs(gray(p) - gray(p + dx));
          count++;
        }
      }
      if (clean && error / count < best) { best = error / count; shift = dx; }
    }
    if (!shift) continue;
    for (let j = -1; j <= h; j++) for (let i = -1; i <= w; i++) {
      const p = (y + j) * width + x + i;
      samples.set(p, p + shift);
    }
  }
  return samples;
}

/** A rough model box can include a face or cut through the last line. Look for
 * detached glyphs connected by normal inter-letter and inter-line gaps. A long
 * stroke reaching the search edge is a boundary, never an erase candidate. */
export function locateLettering(source: ImageDataLike, block: TextBlock, text: string, neighbours: readonly Rect[]): LetteringRegion | undefined {
  const rect = block.rect;
  if (block.manual || rect.w < 8 || rect.h < 6 || source.data.length !== source.width * source.height * 4) return;
  const dx = Math.min(72, Math.max(14, rect.w * 0.38));
  const dy = Math.min(72, Math.max(14, rect.h * 0.52));
  const x0 = Math.max(0, Math.floor(rect.x - dx)), y0 = Math.max(0, Math.floor(rect.y - dy));
  const w = Math.min(source.width, Math.ceil(rect.x + rect.w + dx)) - x0;
  const h = Math.min(source.height, Math.ceil(rect.y + rect.h + dy)) - y0;
  if (w <= 0 || h <= 0 || w * h > 500_000) return;
  const tone = new Uint8Array(w * h);
  const histogram = new Uint32Array(256);
  const pageIndex = (i: number) => (Math.floor(i / w) + y0) * source.width + i % w + x0;
  let peak = 0;
  const data = source.data;
  for (let i = 0; i < tone.length; i++) {
    const p = pageIndex(i) * 4;
    const value = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
    tone[i] = value;
    if (contains(rect, x0 + i % w, y0 + Math.floor(i / w)) && ++histogram[value] > histogram[peak]) peak = value;
  }
  const count = text.match(/[\p{L}\p{N}]/gu)?.length ?? 0;
  const displayCandidate = rect.h >= 30 && rect.w >= 3 * rect.h && count >= 4 && count <= 24 &&
    /^[A-Z0-9\s'-]+$/.test(text) && histogram.subarray(0, 100).reduce((a, b) => a + b, 0) > rect.w * rect.h * 0.3;
  const inverted = block.inverted || peak < 96;
  const isInk = (v: number) => displayCandidate ? v > 210 :
    inverted ? v > Math.max(90, peak + 50) : v < Math.min(175, peak - 44);
  const labels = new Int32Array(w * h);
  const parts: Mark[] = [];
  const offsets = [-w - 1, -w, -w + 1, -1, 1, w - 1, w, w + 1];
  for (let i = 0; i < tone.length; i++) {
    if (labels[i] || !isInk(tone[i])) continue;
    const pixels = [i];
    labels[i] = -1;
    let left = w, top = h, right = 0, bottom = 0;
    for (const j of pixels) {
      const x = j % w, y = Math.floor(j / w);
      left = Math.min(left, x); right = Math.max(right, x);
      top = Math.min(top, y); bottom = Math.max(bottom, y);
      for (const step of offsets) {
        const k = j + step;
        if (k < 0 || k >= tone.length || labels[k] || Math.abs(k % w - x) > 1 || !isInk(tone[k])) continue;
        labels[k] = -1;
        pixels.push(k);
      }
    }
    const width = right - left + 1, height = bottom - top + 1;
    if (left === 0 || top === 0 || right === w - 1 || bottom === h - 1 ||
        height > rect.h * 1.15 || width > rect.w || width > 10 * height || height > 12 * width) continue;
    const cx = x0 + (left + right) / 2, cy = y0 + (top + bottom) / 2;
    if (!contains(rect, cx, cy) && neighbours.some(box => contains(box, cx, cy))) continue;
    if (parts.length >= 500) return;
    parts.push({ x: x0 + left, y: y0 + top, w: width, h: height, cx, cy, pixels });
    for (const j of pixels) labels[j] = parts.length;
  }
  if (displayCandidate) {
    const row = parts.filter(m => contains(rect, m.cx, m.cy) && m.h >= rect.h * 0.68 &&
      m.w <= m.h * 1.4 && m.w >= m.h * 0.1 && m.pixels.length > m.h * m.w * 0.2);
    if (row.length !== count || unionRect(row).w < rect.w * 0.75 ||
        row.some(m => Math.abs(m.cy - row[0].cy) > rect.h * 0.12)) return;
    const mask = new Set<number>(), border = new Set<number>();
    let dark = 0, edge = 0;
    for (const letter of row) for (const i of letter.pixels) {
      mask.add(pageIndex(i));
      for (const step of offsets) {
        const j = i + step;
        if (labels[j]) continue;
        mask.add(pageIndex(j));
        edge++;
        if (tone[j] > 110) continue;
        dark++;
        // The first pixel is often an antialiased fringe. Sample the
        // outside keyline, keeping its actual color rather than averaging
        // dark paper with the lighter counters of the original letters.
        const k = j + step;
        if (k >= 0 && k < tone.length && !labels[k] && tone[k] <= 110 &&
            Math.abs(k % w - j % w) <= 1) border.add(k);
      }
    }
    if (!border.size || dark < edge * 0.4) return;
    const samples = [...border].sort((a, b) => tone[a] - tone[b]);
    const p = pageIndex(samples[Math.floor(samples.length * 0.25)]) * 4;
    const fill: [number, number, number] = [data[p], data[p + 1], data[p + 2]];
    return { rect: unionRect(row), fill, weight: 700, angle: 0, display: true, mask };
  }
  const eligible = parts.filter(m => m.h >= 4 && m.w >= 2 && m.pixels.length >= 5 &&
    m.w <= 3 * m.h && m.pixels.length < m.w * m.h * 0.95);
  const inBox = (m: Mark) => contains(rect, m.cx, m.cy);
  const inside = eligible.filter(inBox).sort((a, b) => a.h - b.h);
  if (inside.length < 3) {
    if (!inverted && block.forcePlate === false && peak >= 225 && rect.w > rect.h && rect.w <= 160 &&
        rect.h <= 40 && /^[a-z]{2,12}(?:\.{2,}|…+)$/i.test(text)) return soundBand(source, rect, peak);
    return;
  }
  const height = inside[Math.floor(inside.length / 2)].h;
  const letters = eligible.filter(m => m.h >= height * 0.5 && m.h <= height * 1.6);
  // A run of touching capitals can span several character cells. Only join
  // it to an established baseline; never use a wide stroke to seed a row.
  const seed = letters.filter(inBox).sort((a, b) => distance(a) - distance(b))[0];
  const joined = parts.filter(m => inBox(m) && m.w > 3 * m.h && m.w <= 5 * m.h &&
    m.h >= height * 0.8 && m.h <= height * 1.2 && m.pixels.length >= m.w * m.h * 0.2 &&
    m.pixels.length < m.w * m.h * 0.85 && letters.some(a => inBox(a) &&
      Math.abs(a.cy - m.cy) <= height * 0.25 && Math.max(a.x - m.x - m.w, m.x - a.x - a.w) <= height));
  letters.push(...joined);
  function distance(m: Mark) {
    return Math.hypot(m.cx - rect.x - rect.w / 2, m.cy - rect.y - rect.h / 2);
  }
  const cluster = new Set([seed]);
  for (const a of cluster) {
    for (const b of letters) {
      if (cluster.has(b)) continue;
      const gapX = Math.max(a.x - b.x - b.w, b.x - a.x - a.w);
      const gapY = Math.max(a.y - b.y - b.h, b.y - a.y - a.h);
      if (gapX > height || gapY > height * (inBox(b) ? 1.65 : 0.9) || Math.min(gapX, gapY) > height * 0.15) continue;
      const steps = Math.ceil(Math.hypot(b.cx - a.cx, b.cy - a.cy));
      let blocked = false;
      for (let k = 1; k < steps && !blocked; k++) {
        const x = Math.round(a.cx + (b.cx - a.cx) * k / steps) - x0;
        const y = Math.round(a.cy + (b.cy - a.cy) * k / steps) - y0;
        blocked = labels[y * w + x] < 0;
      }
      if (!blocked) cluster.add(b);
    }
  }
  const line = [...cluster];
  if (line.filter(inBox).length < 3 || line.length < count * 0.45 || line.length > Math.max(8, count * 2)) return;
  const ink = unionRect(line);
  // Include punctuation and thin I's without following lines into the next panel.
  const marks = parts.filter(m => cluster.has(m) || (m.h <= height * 1.35 && m.w <= height * (m.h < height * 0.35 ? 2.3 : 1.25) &&
    m.cx >= ink.x - height * 0.65 && m.cx <= ink.x + ink.w + height * 0.65 &&
    m.cy >= ink.y - height * 0.15 && m.cy <= ink.y + ink.h + height * 0.65 &&
    (inBox(m) || line.some(letter => Math.abs(letter.cy - m.cy) < height * 0.8 && Math.abs(letter.cx - m.cx) < height * 1.2))));
  const bounds = unionRect(marks);
  const mask = new Set<number>();
  const sums = [0, 0, 0];
  let samples = 0;
  for (const mark of marks) for (const i of mark.pixels) {
    mask.add(pageIndex(i));
    for (const step of offsets) {
      const j = i + step;
      if (labels[j]) continue;
      const pixel = pageIndex(j);
      mask.add(pixel);
      if (Math.abs(tone[j] - peak) > 14) continue;
      for (let c = 0; c < 3; c++) sums[c] += data[pixel * 4 + c];
      samples++;
    }
  }
  if (!samples) return;
  const fill = sums.map(value => Math.round(value / samples)) as [number, number, number];
  const density = line.reduce((sum, m) => sum + m.pixels.length / (m.w * m.h), 0) / line.length;
  const dots = block.forcePlate === false && !inverted && rect.h > 2 * rect.w && text.match(/[・.]{2,6}$/u);
  return { rect: bounds, fill, angle: baselineAngle(line, height), mask,
    samples: dots ? repairDots(source, marks, dots[0].length) : undefined,
    weight: density >= 0.7 ? 700 : density >= 0.56 ? 600 : density < 0.33 ? 400 : 500 };
}
