import type { ImageDataLike } from "../detect/detect.js";
import type { Rect, TextBlock, TranslationEntry } from "../shared/contracts.js";

export const ART_WARNING = "line-art-guard:art";

/** A bright background alone can still contain substantial dark artwork. */
export function hasWhiteBubbleContrast(brightRatio: number, darkRatio: number): boolean {
  return brightRatio >= 0.75 && darkRatio <= 0.18;
}

/** Check the original block shape, but sample and paint only visible pixels. */
export function whiteBubbleRect(image: ImageDataLike, block: Rect, residual = false): Rect | undefined {
  const aspect = block.w / block.h;
  if (aspect < 0.4 || aspect > 2.6) return undefined;
  const rect = clampRect(block, image.width, image.height);
  const { x, y, w, h } = rect;
  if (!w || !h) return undefined;
  let bright = 0, dark = 0, whiteEdge = 0;
  for (let row = y; row < y + h; row++) for (let col = x; col < x + w; col++) {
    const [r, g, b] = readPixel(image, col, row);
    const grayscale = 299 * r + 587 * g + 114 * b;
    if (residual && grayscale >= 230_000 && (row === y || col === x || row === y + h - 1 || col === x + w - 1)) whiteEdge++;
    if (grayscale >= 200_000) bright++;
    else if (grayscale <= 80_000) dark++;
  }
  const area = w * h;
  // Dense lettering can fail the regular contrast check even in a white
  // balloon. Require a nearly uninterrupted white border before retrying.
  const enclosed = residual && w >= 24 && h >= 24 && bright / area >= 0.65 &&
    whiteEdge >= 0.98 * (2 * (w + h) - 4);
  return enclosed || hasWhiteBubbleContrast(bright / area, dark / area) ? rect : undefined;
}

/** A tight detector crop may stop inside a stroke. Search only for a nearby
 * white margin and reject the entire extension if a panel line crosses it.
 * The caller must already have a transcription for this region. */
export function enclosedDialogueRect(image: ImageDataLike, block: Rect): Rect | undefined {
  const { x, y, w, h } = clampRect(block, image.width, image.height);
  if (w < 18 || h < 12 || w > h * 3 || h > w * 3) return;
  const limit = Math.min(18, Math.ceil(image.width * 0.016), Math.ceil(Math.min(w, h) * 0.4));
  if (limit < 3) return;
  const light = (col: number, row: number) => {
    const [red, green, blue] = readPixel(image, col, row);
    return Math.min(red, green, blue);
  };
  // Stop at the first two blank scanlines. A single blank column may be
  // the gap between the final letter and a period.
  const margin = (vertical: boolean, origin: number, step: number) => {
    let blank = 0;
    for (let d = 1; d <= limit; d++) {
      const pos = origin + step * d;
      if (pos < 0 || pos >= (vertical ? image.width : image.height)) return 0;
      let clear = true;
      for (let i = 0; i < (vertical ? h : w); i++) {
        if ((vertical ? light(pos, y + i) : light(x + i, pos)) < 195) { clear = false; break; }
      }
      blank = clear ? blank + 1 : 0;
      if (blank === 2) return d;
    }
    return 0;
  };
  const left = margin(true, x, -1), right = margin(true, x + w - 1, 1);
  const top = margin(false, y, -1), bottom = margin(false, y + h - 1, 1);
  if (!left || !right || !top || !bottom) return;
  const rect = { x: x - left, y: y - top, w: w + left + right, h: h + top + bottom };
  let white = 0, ink = 0;
  for (let row = rect.y; row < rect.y + rect.h; row++) for (let col = rect.x; col < rect.x + rect.w; col++) {
    const tone = light(col, row);
    if (tone < 195 && (row === rect.y || col === rect.x || row === rect.y + rect.h - 1 || col === rect.x + rect.w - 1)) return;
    if (tone >= 225) white++;
    if (tone < 130 && col >= x && col < x + w && row >= y && row < y + h) ink++;
  }
  return ink && white >= rect.w * rect.h * 0.58 ? rect : undefined;
}

/** Use a small amount of blank paper around a tight crop for layout only.
 * Expand symmetrically and keep a gutter between the text and surrounding ink. */
export function dialogueLayoutRect(image: ImageDataLike, block: Rect): Rect {
  const { x, y, w, h } = clampRect(block, image.width, image.height);
  const gutter = Math.max(2, Math.round(image.width * 0.004));
  const limit = Math.round(image.width * 0.015);
  const bright = (col: number, row: number) => {
    const i = (row * image.width + col) * 4;
    return image.data[i] >= 225 && image.data[i + 1] >= 225 && image.data[i + 2] >= 225;
  };
  const maxX = Math.min(x, image.width - x - w, Math.floor(w * 0.3) + gutter, limit + gutter);
  const maxY = Math.min(y, image.height - y - h, Math.floor(h * 0.2) + gutter, limit + gutter);
  let dx = 0, dy = 0;
  columns: while (dx < maxX) {
    for (let row = y; row < y + h; row++) {
      if (!bright(x - dx - 1, row) || !bright(x + w + dx, row)) break columns;
    }
    dx++;
  }
  dx = Math.max(0, dx - gutter);
  rows: while (dy < maxY) {
    for (let col = x - dx; col < x + w + dx; col++) {
      if (!bright(col, y - dy - 1) || !bright(col, y + h + dy)) break rows;
    }
    dy++;
  }
  dy = Math.max(0, dy - gutter);
  return { x: x - dx, y: y - dy, w: w + 2 * dx, h: h + 2 * dy };
}

/** Pool horizontal and vertical runs in a histogram to avoid storing every stroke. */
function artStats(image: ImageDataLike, block: TextBlock) {
  const { x, y, w, h } = clampRect(block.rect, image.width, image.height);
  const columns = new Uint32Array(w);
  const runs = new Uint32Array(Math.max(w, h) + 1);
  let dark = 0, midtones = 0, runCount = 0, bands = 0, bandHeight = 0;
  function finishRun(length: number) {
    if (length) { runs[length]++; runCount++; }
  }
  function finishBand() {
    if (bandHeight && bandHeight <= h * 0.45) bands++;
    bandHeight = 0;
  }
  for (let row = 0; row < h; row++) {
    let rowDark = 0, run = 0;
    for (let col = 0; col < w; col++) {
      const [r, g, b] = readPixel(image, x + col, y + row);
      const brightness = 0.299 * r + 0.587 * g + 0.114 * b;
      if (brightness < 64) {
        rowDark++;
        run++;
        columns[col]++;
      } else {
        if (brightness < 224) midtones++;
        finishRun(run);
        finishRun(columns[col]);
        run = columns[col] = 0;
      }
    }
    finishRun(run);
    dark += rowDark;
    if (rowDark >= w * 0.12) bandHeight++;
    else finishBand();
  }
  finishBand();
  for (const length of columns) finishRun(length);
  function runAt(rank: number) {
    for (let i = 1; i < runs.length; i++) {
      rank -= runs[i];
      if (rank < 0) return i;
    }
    return 0;
  }
  const median = runCount ? (runAt(Math.floor((runCount - 1) / 2)) + runAt(Math.floor(runCount / 2))) / 2 : 0;
  const area = Math.max(1, w * h);
  return { dark: dark / area, midtones: midtones / area, median, bands };
}

/** Small dialogue can look like a single solid band. Skip only the rejection scan. */
function rejectedArtStats(image: ImageDataLike, block: TextBlock) {
  if (block.source === "bubble" || block.rect.w * block.rect.h < 3000) return undefined;
  const stats = artStats(image, block);
  if (stats.dark > 0.30 || stats.midtones > 0.32 || stats.median > 6 || stats.bands < 2) return stats;
  return undefined;
}

export function isArtBlock(imageData: ImageDataLike, block: TextBlock): boolean {
  return rejectedArtStats(imageData, block) !== undefined;
}

export function filterArtBlocks(image: ImageDataLike, candidates: TextBlock[]) {
  const blocks: TextBlock[] = [];
  const skipped: Array<{ blockId: number; reason: string }> = [];
  const protectedRects: Rect[] = [];
  const records = [];
  for (const block of candidates) {
    const stats = rejectedArtStats(image, block);
    if (stats) {
      skipped.push({ blockId: block.id, reason: ART_WARNING });
      protectedRects.push(block.rect);
      if (records.length < 20) {
        const { x, y, w, h } = block.rect;
        records.push({ id: block.id, rect: [x, y, w, h], dark: stats.dark, midtone: stats.midtones, run: stats.median, area: w * h });
      }
    } else blocks.push(block);
  }
  const dataset = globalThis.document?.documentElement?.dataset;
  if (dataset) {
    let json = JSON.stringify(records);
    while (json.length > 4000) {
      records.pop();
      json = JSON.stringify(records);
    }
    dataset.mlArt = json;
  }
  return { blocks, skipped, protectedRects };
}

export function safePlateFill(image: ImageDataLike, block: TextBlock, fill: [number, number, number]): [number, number, number] {
  const luminance = (0.299 * fill[0] + 0.587 * fill[1] + 0.114 * fill[2]) / 255;
  return luminance < 0.25 && artStats(image, block).midtones > 0.2 ? [255, 255, 255] : fill;
}

export type TextLikelihoodSkipReason = "low-text-likelihood" | "background-busy" | "text-mask-too-sparse";
export interface TextLikelihoodAssessment { accepted: boolean; score: number; inkRatio: number; backgroundSpread: number; rowCoverage: number; reason?: TextLikelihoodSkipReason; }
export interface TextLikelihoodFilterResult { blocks: TextBlock[]; skipped: Array<{ blockId: number; reason: TextLikelihoodSkipReason }>; }

/** A conservative guard for tiny marks on textured artwork. It only filters candidates. */
export function assessTextLikelihood(image: ImageDataLike, block: TextBlock): TextLikelihoodAssessment {
  const rect = clampRect(block.rect, image.width, image.height);
  const width = Math.max(0, Math.floor(rect.w));
  const height = Math.max(0, Math.floor(rect.h));
  if (!width || !height) return { accepted: false, score: 0, inkRatio: 0, backgroundSpread: 0, rowCoverage: 0, reason: "low-text-likelihood" };
  const threshold = block.inverted ? 205 : 130;
  const lumas: number[] = [];
  const pixels = new Float32Array(width * height);
  const inkMask = new Uint8Array(width * height);
  const inkRows = new Set<number>();
  let ink = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const px = readPixel(image, rect.x + x, rect.y + y);
    const luma = 0.299 * px[0] + 0.587 * px[1] + 0.114 * px[2];
    pixels[y * width + x] = luma;
    const isInk = block.inverted ? luma > threshold : luma < threshold;
    if (isInk) { ink++; inkMask[y * width + x] = 1; inkRows.add(y); }
    else lumas.push(luma);
  }
  const area = width * height;
  const inkRatio = ink / Math.max(1, area);
  const rowCoverage = inkRows.size / Math.max(1, height);
  const backgroundSpread = standardDeviation(lumas);
  const connectedness = inkConnectedness(inkMask, width, height, ink);
  const compact = width <= 80 && height <= 46;
  const score = Math.max(0, Math.min(1, inkRatio * 1.8 + rowCoverage * 0.35 + connectedness * 0.2 - Math.max(0, backgroundSpread - 14) / 90));
  const sparse = inkRatio < (compact ? 0.03 : 0.018) || rowCoverage < 0.07;
  const busy = compact ? (backgroundSpread > 20 && inkRatio < 0.24) : (backgroundSpread > 38 && inkRatio < 0.12);
  const fragmented = compact && inkRatio < 0.1 && connectedness < 0.22;
  if (busy || fragmented || (!sparse && score < 0.1)) {
    if (compact && hasGlyphEvidence(inkMask, pixels, width, height)) return { accepted: true, score, inkRatio, backgroundSpread, rowCoverage };
    return { accepted: false, score, inkRatio, backgroundSpread, rowCoverage, reason: "low-text-likelihood" };
  }
  if (sparse) return { accepted: false, score, inkRatio, backgroundSpread, rowCoverage, reason: "text-mask-too-sparse" };
  return { accepted: true, score, inkRatio, backgroundSpread, rowCoverage };
}

/** Rescue compact rejects only when repeated glyph-sized components have sharp edges. */
function hasGlyphEvidence(mask: Uint8Array, pixels: Float32Array, width: number, height: number): boolean {
  let edges = 0, sharpEdges = 0, repeatedRows = 0;
  for (let y = 0; y < height; y++) {
    let runs = 0;
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (mask[i] && (x === 0 || !mask[i - 1])) runs++;
      for (const j of [x + 1 < width ? i + 1 : -1, y + 1 < height ? i + width : -1]) {
        if (j < 0 || mask[i] === mask[j]) continue;
        edges++;
        if (Math.abs(pixels[i] - pixels[j]) >= 100) sharpEdges++;
      }
    }
    if (runs >= 4) repeatedRows++;
  }
  if (edges === 0 || sharpEdges / edges < 0.5 || repeatedRows < 4) return false;
  const seen = new Uint8Array(mask.length);
  let glyphs = 0;
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i] || seen[i]) continue;
    const queue = [i]; seen[i] = 1;
    let minX = i % width, maxX = minX, minY = Math.floor(i / width), maxY = minY;
    for (let head = 0; head < queue.length; head++) {
      const current = queue[head], x = current % width, y = Math.floor(current / width);
      minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
      for (const [nx, ny] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]]) {
        if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
        const next = ny * width + nx;
        if (mask[next] && !seen[next]) { seen[next] = 1; queue.push(next); }
      }
    }
    const w = maxX - minX + 1, h = maxY - minY + 1;
    if (queue.length >= 4 && w >= 2 && w <= 8 && h >= 3 && h <= 12 && h >= w * 0.5) glyphs++;
  }
  return glyphs >= 5;
}

export function filterTextBlocksByLikelihood(image: ImageDataLike, blocks: TextBlock[]): TextLikelihoodFilterResult {
  const accepted: TextBlock[] = [];
  const skipped: TextLikelihoodFilterResult["skipped"] = [];
  for (const block of blocks) {
    if (block.source === "bubble") {
      accepted.push(block);
      continue;
    }
    const assessment = assessTextLikelihood(image, block);
    if (assessment.accepted) accepted.push(block);
    else skipped.push({ blockId: block.id, reason: assessment.reason ?? "low-text-likelihood" });
  }
  return { blocks: accepted, skipped };
}

/** Reject only clearly sparse backfill candidates; preserve marginal text for the provider. */
export function filterBackfillByLikelihood(image: ImageDataLike, blocks: TextBlock[]): { blocks: TextBlock[]; skipped: number[] } {
  const retained: TextBlock[] = [];
  const skipped: number[] = [];
  for (const block of blocks) {
    const assessment = assessTextLikelihood(image, block);
    if (assessment.inkRatio < 0.015 || assessment.rowCoverage < 0.06 || assessment.score < 0.08) skipped.push(block.id);
    else retained.push(block);
  }
  return { blocks: retained, skipped };
}

/** Select provider-empty blocks whose crop still contains visible, likely lettering. */
export function selectEmptyRetryBlocks(image: ImageDataLike, blocks: TextBlock[], emptyBlockIds: number[], maxBlocks = 6): TextBlock[] {
  const empty = new Set(emptyBlockIds);
  return blocks
    .map((block) => ({ block, assessment: assessTextLikelihood(image, block) }))
    .filter(({ block, assessment }) => empty.has(block.id) &&
      (block.source === "bubble" || (assessment.accepted && assessment.inkRatio >= 0.06)))
    .sort((left, right) => right.assessment.inkRatio - left.assessment.inkRatio || left.block.id - right.block.id)
    .slice(0, Math.max(0, Math.floor(maxBlocks)))
    .map(({ block }) => block);
}

export function isLikelySmallLabel(block: TextBlock, entry: TranslationEntry): boolean {
  const source = entry.sourceText.trim();
  if (block.rect.w >= 80 || block.rect.h >= 24 || /\p{Script=Han}/u.test(source)) return false;
  const words = source.match(/[A-Za-z]+(?:['’.-][A-Za-z]+)?/gu) ?? [];
  const translatedLength = Array.from(entry.translatedText.trim().replace(/\s+/gu, "")).length;
  return words.length > 0 && words.length <= 2 && translatedLength <= 3;
}

/** Suppress tiny OCR fragments before provider/render work when no larger row neighbour exists. */
export function isIsolatedSmallFragment(block: TextBlock, blocks: TextBlock[]): boolean {
  const source = block.sourceText.trim();
  const normalized = source.replace(/[\p{P}\p{S}\s]+/gu, "");
  if (!normalized || Array.from(normalized).length > 3 || /\p{Script=Han}/u.test(normalized)) return false;
  const rect = block.rect;
  return !blocks.some((candidate) => candidate.id !== block.id && hasLargerRowNeighbour(rect, candidate.rect) && candidate.sourceText.trim().replace(/[\p{P}\p{S}\s]+/gu, "").length > normalized.length);
}

function hasLargerRowNeighbour(left: Rect, right: Rect): boolean {
  const overlap = Math.max(0, Math.min(left.y + left.h, right.y + right.h) - Math.max(left.y, right.y));
  const gap = Math.max(right.x - (left.x + left.w), left.x - (right.x + right.w), 0);
  return overlap / Math.max(1, Math.min(left.h, right.h)) >= 0.5 && gap <= 1.2 * Math.min(left.h, right.h);
}

export function isCreditLine(entry: Pick<TranslationEntry, "sourceText"> & Partial<Pick<TextBlock, "rect" | "textLikelihood" | "source">>): boolean {
  const source = entry.sourceText.trim();
  return (entry.source !== "bubble" && (entry.textLikelihood ?? 1) < 0.05 && (entry.rect?.h ?? Infinity) < 24)
    || /^(?:(?:translation|lettering|cover(?: art)?|editor|art|story)\s*(?::|\bby\b)|www\.|home\s*page\s*:)/i.test(source)
    || /^by\s+(?!(?:the|my|our|his|her|your|then|now|tomorrow|any|no|all)\b)[\p{L}.’'-]+(?:\s+[\p{L}.’'-]+){1,3}$/iu.test(source)
    || /^©|^在.*在线阅读$|^<[^>]+>$/u.test(source);
}

export function isSignLikeGroup(sourceText: string, rect: Rect): boolean {
  const source = sourceText.trim();
  const words = source.split(/\s+/u).filter(Boolean);
  if (words.length < 2 || rect.w <= 0 || rect.h / rect.w <= 1) return false;
  return /[A-Z]/u.test(source) && !/[a-z]/u.test(source) && words.every((word) => /^[A-Z0-9][A-Z0-9'’.,:;!?&()\/-]*$/u.test(word));
}

function clampRect(rect: Rect, width: number, height: number): Rect {
  const x = Math.max(0, Math.min(width, Math.floor(rect.x)));
  const y = Math.max(0, Math.min(height, Math.floor(rect.y)));
  const x1 = Math.max(x, Math.min(width, Math.ceil(rect.x + rect.w)));
  const y1 = Math.max(y, Math.min(height, Math.ceil(rect.y + rect.h)));
  return { x, y, w: x1 - x, h: y1 - y };
}

function readPixel(image: ImageDataLike, x: number, y: number): [number, number, number] {
  const channels = image.data.length === image.width * image.height ? 1 : 4;
  const offset = (y * image.width + x) * channels;
  return [image.data[offset] ?? 0, channels === 1 ? image.data[offset] ?? 0 : image.data[offset + 1] ?? 0, channels === 1 ? image.data[offset] ?? 0 : image.data[offset + 2] ?? 0];
}

function standardDeviation(values: number[]): number {
  if (!values.length) return 0;
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  return Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length);
}

function inkConnectedness(mask: Uint8Array, width: number, height: number, ink: number): number {
  if (!ink) return 0;
  let links = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const index = y * width + x;
    if (!mask[index]) continue;
    if (x + 1 < width && mask[index + 1]) links++;
    if (y + 1 < height && mask[index + width]) links++;
  }
  return links / Math.max(1, ink);
}

export function refineBlockToInk(image: ImageDataLike, block: TextBlock): TextBlock {
  const rect = clampRect(block.rect, image.width, image.height);
  const width = Math.max(0, Math.floor(rect.w));
  const height = Math.max(0, Math.floor(rect.h));
  if (!width || !height) return block;
  const threshold = block.inverted ? 205 : 130;
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const px = readPixel(image, rect.x + x, rect.y + y);
    const luma = 0.299 * px[0] + 0.587 * px[1] + 0.114 * px[2];
    const isInk = block.inverted ? luma > threshold : luma < threshold;
    if (!isInk) continue;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  if (maxX < minX || maxY < minY) return block;
  const inkArea = (maxX - minX + 1) * (maxY - minY + 1);
  if (inkArea < width * height * 0.05) return block;
  const pad = 2;
  const x = Math.max(rect.x, rect.x + minX - pad);
  const y = Math.max(rect.y, rect.y + minY - pad);
  const x1 = Math.min(rect.x + rect.w, rect.x + maxX + 1 + pad);
  const y1 = Math.min(rect.y + rect.h, rect.y + maxY + 1 + pad);
  const next = { x, y, w: Math.max(1, x1 - x), h: Math.max(1, y1 - y) };
  return { ...block, rect: next, layoutRect: { ...next }, anchorRect: { ...next }, eraseRect: undefined, strokeMask: { ...block.strokeMask, bounds: next } };
}
