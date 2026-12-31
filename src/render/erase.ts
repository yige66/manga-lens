import type { ImageDataLike } from "../detect/detect.js";
import { isCreditLine } from "./quality.js";
import type { EntryStyle, Rect, TextBlock } from "../shared/contracts.js";
import type { EraseStageTimings } from "../shared/contracts.js";

export interface EraseOptions {
  openingSize?: number;
  dilationPx?: number;
  fill?: [number, number, number];
  clipRect?: Rect;
  pageInkMask?: PageInkMask;
  deferImage?: boolean;
}

export interface PageInkMask {
  scale: 2;
  width: number;
  height: number;
  data: Uint8Array;
  max: Uint8Array;
}

/** Build the single page-level luminance mask reused by all erase blocks. */
export function buildPageInkMask(source: ImageDataLike): PageInkMask {
  const scale = 2 as const;
  const width = Math.ceil(source.width / scale);
  const height = Math.ceil(source.height / scale);
  const data = new Uint8Array(width * height);
  const max = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    let minLuma = 255;
    let maxLuma = 0;
    for (let oy = 0; oy < scale; oy++) for (let ox = 0; ox < scale; ox++) {
      const px = x * scale + ox;
      const py = y * scale + oy;
      if (px >= source.width || py >= source.height) continue;
      const offset = (py * source.width + px) * 4;
      const value = Math.round((source.data[offset] ?? 0) * 0.299 + (source.data[offset + 1] ?? 0) * 0.587 + (source.data[offset + 2] ?? 0) * 0.114);
      minLuma = Math.min(minLuma, value);
      maxLuma = Math.max(maxLuma, value);
    }
    const index = y * width + x;
    data[index] = minLuma < 175 ? 1 : 0;
    max[index] = maxLuma;
  }
  return { scale, width, height, data, max };
}

export type EraseSkipReason = "credit-line" | "mask-coverage-low" | "mask-coverage-high" | "line-art-guard" | "background-busy" | "erase-residual";

export interface EraseResult {
  imageData: ImageDataLike;
  mask: Uint8Array;
  fill: [number, number, number];
  threshold: number;
  dilationPx: number;
  changedPx: number;
  outsideChangedPx: number;
  residualPct: number;
  eraseResidual: number;
  maskCoveragePct: number;
  inkPixels?: number;
  skippedReason?: EraseSkipReason;
  maskIndices?: number[];
  eraseStages?: EraseStageTimings;
}

export function textColorForFill(fill: [number, number, number]): string {
  const luma = 0.299 * fill[0] + 0.587 * fill[1] + 0.114 * fill[2];
  return luma >= 150 ? "#111111" : "#ffffff";
}

export function applyEraseFillTextStyle(style: Pick<EntryStyle, "color" | "outline" | "outlineColor">, fill: [number, number, number]): void {
  const luminance = (0.299 * fill[0] + 0.587 * fill[1] + 0.114 * fill[2]) / 255;
  if (luminance < 0.45) {
    style.color = "#ffffff";
    style.outline = 1;
    style.outlineColor = "rgba(0,0,0,0.45)";
  } else if (luminance > 0.55) {
    style.color = "#1a1a1a";
    style.outline = 1;
    style.outlineColor = "rgba(255,255,255,0.5)";
  }
}

export interface SkippedEraseBlock { blockId: number; reason: EraseSkipReason | string; }

export interface GroupEraseResult extends EraseResult {
  skippedBlocks: SkippedEraseBlock[];
  /** The first region's fill cannot represent neighbouring bubbles on different paper. */
  fillsByBlock?: ReadonlyMap<number, EraseResult["fill"]>;
  eraseStages?: EraseStageTimings;
}

export function canDrawAfterErase(result: GroupEraseResult): boolean {
  return result.skippedBlocks.length === 0 && result.mask.some((value) => value !== 0);
}

/** Resolve the erase-only geometry without changing the block's layout anchor. */
export function getEraseRect(source: ImageDataLike, block: TextBlock, pageInkMask?: PageInkMask): Rect {
  return block.eraseRect ?? expandedEraseRect(source, block, pageInkMask);
}

export function eraseBlock(source: ImageDataLike, block: TextBlock, options: EraseOptions = {}): EraseResult {
  return eraseRegion(source, block, options, getEraseRect(source, block, options.pageInkMask));
}

function eraseRegion(source: ImageDataLike, block: TextBlock, options: EraseOptions, targetRect: Rect, bounds?: Rect): EraseResult {
  const eraseStarted = performance.now();
  const dilationPx = Math.max(0, Math.floor(options.dilationPx ?? 1));
  const haloRadius = dilationPx + 2;
  const region = bounds ?? clampRect(expandRect(targetRect, haloRadius), source.width, source.height);
  const x0 = Math.max(0, Math.floor(region.x));
  const y0 = Math.max(0, Math.floor(region.y));
  const x1 = Math.min(source.width, Math.ceil(region.x + region.w));
  const y1 = Math.min(source.height, Math.ceil(region.y + region.h));
  const width = Math.max(0, x1 - x0);
  const height = Math.max(0, y1 - y0);
  const threshold = block.inverted ? 80 : 175;
  const localInk = new Uint8Array(width * height);
  const localPixels: Array<[number, number, number]> = [];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const px = x + x0;
    const py = y + y0;
    const pixel = readPixel(source, px, py);
    localPixels.push(pixel);
    localInk[y * width + x] = pageMayContainInk(options.pageInkMask, px, py, threshold, block.inverted) && isInk(pixel, threshold, block.inverted) ? 1 : 0;
  }
  const lineArtMask = detectThinLineArt(localPixels, width, height);

  const openingSize = Math.max(3, options.openingSize ?? 15);
  const opened = options.pageInkMask ? openingDownsampled(localInk, width, height, openingSize) : opening(localInk, width, height, openingSize);
  const textMask = new Uint8Array(localInk.length);
  const blockArea = clippedArea(targetRect, source.width, source.height);
  let inkCount = 0;
  for (let index = 0; index < localInk.length; index++) {
    const x = x0 + (index % width);
    const y = y0 + Math.floor(index / width);
    const insideBlock = insideRect(targetRect, x, y);
    const localX = index % width;
    const localY = Math.floor(index / width);
    const openedValue = options.pageInkMask
      ? opened[Math.floor(localY / options.pageInkMask.scale) * Math.ceil(width / options.pageInkMask.scale) + Math.floor(localX / options.pageInkMask.scale)]
      : opened[index];
    textMask[index] = insideBlock && localInk[index] && !openedValue ? 1 : 0;
    inkCount += textMask[index];
  }
  if (!inkCount) {
    const rowTextMask = maskTextRowsByStrokeCount(localInk, width, height, x0, y0, targetRect);
    for (let index = 0; index < rowTextMask.length; index++) {
      textMask[index] = rowTextMask[index];
      inkCount += textMask[index];
    }
    if (!inkCount) {
      for (let index = 0; index < localInk.length; index++) {
        const x = x0 + (index % width);
        const y = y0 + Math.floor(index / width);
        const insideBlock = insideRect(targetRect, x, y);
        const value = insideBlock && localInk[index] ? 1 : 0;
        textMask[index] = value;
        inkCount += value;
      }
    }
  }

  const backgroundSpread = paperSpread(localPixels, localInk);  const maskCoveragePct = blockArea ? inkCount / blockArea * 100 : 0;
  const skippedReason: EraseSkipReason | undefined = isCreditLine(block) ? "credit-line" : backgroundSpread > 32 ? "background-busy" : maskCoveragePct < 2
    ? "mask-coverage-low"
    : maskCoveragePct > 85
      ? "mask-coverage-high"
      : undefined;
  const flatRegion = analyzeFlatness(localPixels, lineArtMask, width, height);
  const fill = options.fill ?? (flatRegion.flat ? sampleBackgroundRegion(localPixels, localInk, lineArtMask, block.inverted) : sampleBackgroundRing(source, block, threshold, targetRect));
  const maskBuildMs = performance.now() - eraseStarted;
  if (skippedReason) {
    return {
      imageData: cloneImage(source),
      mask: new Uint8Array(source.width * source.height),
      fill,
      threshold,
      dilationPx,
      changedPx: 0,
      outsideChangedPx: 0,
      residualPct: 0,
      eraseResidual: 0,
      maskCoveragePct,
      inkPixels: inkCount,
      skippedReason,
      eraseStages: { maskBuild: maskBuildMs, perGroupErase: 0, halo: 0, residual: 0 }
    };
  }

  const clip = options.clipRect ? unionRects(options.clipRect, targetRect) : targetRect;
  const haloStarted = performance.now();
  const dilated = expandMask(textMask, width, height, dilationPx);
  const halo = expandMask(textMask, width, height, dilationPx + 2);
  const haloMs = performance.now() - haloStarted;
  const fillLuma = 0.299 * fill[0] + 0.587 * fill[1] + 0.114 * fill[2];
  const output = options.deferImage ? source : cloneImage(source);
  const fullMask = new Uint8Array(source.width * source.height);
  let changedPx = 0;
  let outsideChangedPx = 0;
  let residual = 0;
  const maskIndices: number[] = [];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const inText = dilated[y * width + x];
    if (!inText && !halo[y * width + x]) continue;
    const px = x + x0;
    const py = y + y0;
    // Only original ink may use the margin; neither dilation may spread into it.
    if (bounds && !textMask[y * width + x] && !insideRect(block.rect, px, py)) continue;
    if (!insideRect(clip, px, py)) continue;
    if (lineArtMask[y * width + x]) continue;
    if (!inText) {
      const sample = readPixel(source, px, py);
      const sampleLuma = 0.299 * sample[0] + 0.587 * sample[1] + 0.114 * sample[2];
      if (Math.abs(sampleLuma - fillLuma) > 45) continue;
    }
    fullMask[py * source.width + px] = 1;
    maskIndices.push(py * source.width + px);
    const index = (py * source.width + px) * 4;
    const before = [output.data[index], output.data[index + 1], output.data[index + 2]];
    if (!options.deferImage) {
      output.data[index] = fill[0];
      output.data[index + 1] = fill[1];
      output.data[index + 2] = fill[2];
    }
    if (before[0] !== fill[0] || before[1] !== fill[1] || before[2] !== fill[2]) {
      changedPx++;
      if (!insideRect(clip, px, py)) outsideChangedPx++;
    }
    if (textMask[y * width + x] && !lineArtMask[y * width + x] && isInk(options.deferImage ? fill : readPixel(output, px, py), threshold, block.inverted)) residual++;
  }
  const eraseResidual = inkCount ? residual / inkCount * 100 : 0;
  const residualSkip = eraseResidual > 2 ? "erase-residual" : undefined;
  return {
    imageData: output,
    mask: fullMask,
    fill,
    threshold,
    dilationPx,
    changedPx,
    outsideChangedPx,
    residualPct: inkCount ? residual / inkCount * 100 : 0,
    eraseResidual,
    maskCoveragePct,
    inkPixels: inkCount,
    skippedReason: residualSkip,
    maskIndices,
    eraseStages: { maskBuild: maskBuildMs, perGroupErase: Math.max(0, performance.now() - eraseStarted - maskBuildMs - haloMs), halo: haloMs, residual: 0 }
  };
}

export function eraseBlocks(source: ImageDataLike, blocks: TextBlock[], options: EraseOptions = {}, groupRect?: Rect): GroupEraseResult {
  const groupStarted = performance.now();
  const eraseStages: EraseStageTimings = { maskBuild: 0, perGroupErase: 0, halo: 0, residual: 0 };
  const output = cloneImage(source);
  const fullMask = new Uint8Array(source.width * source.height);
  const fullMaskIndices: number[] = [];
  const skippedBlocks: SkippedEraseBlock[] = [];
  blocks = blocks.filter(block => {
    if (!isCreditLine(block)) return true;
    skippedBlocks.push({ blockId: block.id, reason: "credit-line" });
    return false;
  });
  const attempted = blocks.map(block => {
    const { left, top, right, bottom } = plateBounds(block.rect, source.width, source.height);
    const bounds = { x: left, y: top, w: Math.max(0, right - left), h: Math.max(0, bottom - top) };
    const requested = getEraseRect(source, block, options.pageInkMask);
    const x = Math.max(left, requested.x), y = Math.max(top, requested.y);
    const target = { x, y, w: Math.max(0, Math.min(right, requested.x + requested.w) - x), h: Math.max(0, Math.min(bottom, requested.y + requested.h) - y) };
    return { block, result: eraseRegion(source, block, { ...options, deferImage: true, clipRect: bounds }, target, bounds) };
  });
  eraseStages.perGroupErase = performance.now() - groupStarted;
  eraseStages.maskBuild = attempted.reduce((sum, item) => sum + (item.result.eraseStages?.maskBuild ?? 0), 0);
  eraseStages.halo = attempted.reduce((sum, item) => sum + (item.result.eraseStages?.halo ?? 0), 0);
  eraseStages.perGroupErase = Math.max(0, eraseStages.perGroupErase - eraseStages.maskBuild - eraseStages.halo);
  const baseAllowed = groupRect ?? options.clipRect ?? unionBlocks(blocks);
  const allowed = blocks.reduce((rect, block) => unionRects(rect, getEraseRect(source, block, options.pageInkMask)), baseAllowed);
  const groupArea = area(allowed);
  const imageArea = source.width * source.height;
  const inkPixels = attempted.reduce((sum, item) => sum + (item.result.inkPixels ?? 0), 0);
  const flatAnalyses = blocks.map((block) => analyzeEraseRegion(source, getEraseRect(source, block, options.pageInkMask)));
  const flatEraseRegions = blocks.length > 0 && flatAnalyses.every((analysis) => analysis.flat);
  if (blocks.length && groupArea > imageArea * 0.04 && inkPixels / Math.max(1, groupArea) < 0.06 && !flatEraseRegions) {
    return {
      imageData: cloneImage(source),
      mask: new Uint8Array(source.width * source.height),
      fill: attempted[0]?.result.fill ?? options.fill ?? [240, 240, 240],
      threshold: attempted[0]?.result.threshold ?? 175,
      dilationPx: attempted[0]?.result.dilationPx ?? Math.max(0, Math.floor(options.dilationPx ?? 1)),
      changedPx: 0,
      outsideChangedPx: 0,
      residualPct: 0,
      eraseResidual: 0,
      maskCoveragePct: attempted.length ? attempted.reduce((sum, item) => sum + item.result.maskCoveragePct, 0) / attempted.length : 0,
      skippedBlocks: skippedBlocks.concat(blocks.map((block, index) => ({ blockId: block.id, reason: `line-art-guard:${flatAnalyses[index]?.reason ?? "not-flat"}` }))),
      eraseStages
    };
  }

  const results: Array<{ block: TextBlock; result: EraseResult }> = [];
  for (const item of attempted) {
    if (item.result.skippedReason) skippedBlocks.push({ blockId: item.block.id, reason: item.result.skippedReason });
    else results.push(item);
  }
  for (const { result } of results) {
    for (const index of result.maskIndices ?? []) if (result.mask[index]) {
      if (!fullMask[index]) { fullMask[index] = 1; fullMaskIndices.push(index); }
      const offset = index * 4;
      output.data[offset] = result.fill[0];
      output.data[offset + 1] = result.fill[1];
      output.data[offset + 2] = result.fill[2];
      output.data[offset + 3] = source.data[offset + 3] ?? 255;
    }
  }

  let changedPx = 0;
  let outsideChangedPx = 0;
  for (const index of fullMaskIndices) {
    const x = index % source.width;
    const y = Math.floor(index / source.width);
    const offset = index * 4;
    if (source.data[offset] !== output.data[offset] || source.data[offset + 1] !== output.data[offset + 1] || source.data[offset + 2] !== output.data[offset + 2]) {
      changedPx++;
      if (!insideRect(allowed, x, y)) outsideChangedPx++;
    }
  }
  const residualStarted = performance.now();
  const residualPct = measureExpandedResidual(source, output, blocks, allowed, options.pageInkMask);
  eraseStages.residual = performance.now() - residualStarted;
  const eraseResidual = attempted.length ? Math.max(...attempted.map((item) => item.result.eraseResidual)) : 0;
  const first = results[0]?.result ?? attempted[0]?.result;
  return {
    imageData: output,
    mask: fullMask,
    fill: first?.fill ?? options.fill ?? [240, 240, 240],
    fillsByBlock: new Map(results.map(({ block, result }) => [block.id, result.fill])),
    threshold: first?.threshold ?? 175,
    dilationPx: first?.dilationPx ?? Math.max(0, Math.floor(options.dilationPx ?? 1)),
    changedPx,
    outsideChangedPx,
    residualPct,
    eraseResidual,
    maskCoveragePct: attempted.length ? attempted.reduce((sum, item) => sum + item.result.maskCoveragePct, 0) / attempted.length : 0,
    skippedBlocks,
    eraseStages
  };
}

export interface PostEraseRecheck {
  retried: boolean;
  postEraseResidual: number;
  postEraseResidualPixels: number;
  inkBBox?: Rect;
  skipped: boolean;
  result: GroupEraseResult;
}

/** Round the block limit inward because the rectangle painter rounds coverage outward. */
function plateBounds(block: Rect, width: number, height: number) {
  const bounds = expandRect(block, 6);
  return {
    left: Math.max(0, Math.ceil(bounds.x)), top: Math.max(0, Math.ceil(bounds.y)),
    right: Math.min(width, Math.floor(bounds.x + bounds.w)), bottom: Math.min(height, Math.floor(bounds.y + bounds.h))
  };
}

/** Reject a backing that loses more than half its intended area, leaving only the mask. */
export function clampPlateRect(rect: Rect, block: Rect, page: { width: number; height: number }): Rect | undefined {
  const { left, top, right, bottom } = plateBounds(block, page.width, page.height);
  const x = Math.max(left, rect.x);
  const y = Math.max(top, rect.y);
  const w = Math.min(right, rect.x + rect.w) - x;
  const h = Math.min(bottom, rect.y + rect.h) - y;
  return w > 0 && h > 0 && w * h >= area(rect) / 2 ? { x, y, w, h } : undefined;
}

/** Keep the existing page-based area cap when choosing the intended backing. */
export function getEraseResidualPlateRect(
  textRect: Rect,
  blockRect: Rect,
  inkBBox?: Rect,
  page?: { width: number; height: number }
): Rect | undefined {
  const width = page?.width ?? Number.POSITIVE_INFINITY;
  const height = page?.height ?? Number.POSITIVE_INFINITY;
  const cap = area(blockRect) * 1.6;
  if (inkBBox) {
    const inkAware = expandRect(unionRects(textRect, inkBBox), 6);
    if (clippedArea(inkAware, width, height) <= cap) return clampPlateRect(inkAware, blockRect, { width, height });
  }
  const fallback = expandRect(textRect, 4);
  return clippedArea(fallback, width, height) <= cap ? clampPlateRect(fallback, blockRect, { width, height }) : undefined;
}

/** Sample original ink at page resolution, not the downsampled page index. */
export function blockInkMask(source: ImageDataLike, rect: Rect, inverted = false): Uint8Array {
  const mask = new Uint8Array(source.width * source.height);
  const right = Math.min(source.width, Math.ceil(rect.x + rect.w));
  const bottom = Math.min(source.height, Math.ceil(rect.y + rect.h));
  for (let y = Math.max(0, Math.floor(rect.y)); y < bottom; y++) {
    for (let x = Math.max(0, Math.floor(rect.x)); x < right; x++) {
      if (isInk(readPixel(source, x, y), inverted ? 80 : 175, inverted)) mask[y * source.width + x] = 1;
    }
  }
  return mask;
}

/** Paint a clipped square around each ink pixel. False means no ink was present. */
export function drawMaskPlate(target: Uint8ClampedArray, width: number, height: number, mask: Uint8Array, fill: [number, number, number], dilate = 2, block?: Rect): boolean {
  // A residual mask may contain ink from several blocks in the same group.
  const { left, top, right, bottom } = block ? plateBounds(block, width, height) : { left: 0, top: 0, right: width, bottom: height };
  const radius = Math.max(0, Math.floor(dilate));
  const rgba = [...fill, 255];
  let painted = false;
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    const x = i % width;
    const y = Math.floor(i / width);
    if (x < left || x >= right || y < top || y >= bottom) continue;
    painted = true;
    for (let row = Math.max(top, y - radius); row < Math.min(bottom, y + radius + 1); row++) {
      for (let col = Math.max(left, x - radius); col < Math.min(right, x + radius + 1); col++) {
        target.set(rgba, (row * width + col) * 4);
      }
    }
  }
  return painted;
}

/** Paint an opaque text backing when no ink was detected. */
export function drawErasePlate(target: Uint8ClampedArray, width: number, height: number, rect: Rect, fill: [number, number, number], alpha = 1): void {
  const x0 = Math.max(0, Math.floor(rect.x));
  const y0 = Math.max(0, Math.floor(rect.y));
  const x1 = Math.min(width, Math.ceil(rect.x + rect.w));
  const y1 = Math.min(height, Math.ceil(rect.y + rect.h));
  const radius = Math.min(3, Math.max(0, rect.w / 2), Math.max(0, rect.h / 2));
  const alphaByte = Math.round(alpha * 255);
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const nearLeft = x < rect.x + radius;
    const nearRight = x >= rect.x + rect.w - radius;
    const nearTop = y < rect.y + radius;
    const nearBottom = y >= rect.y + rect.h - radius;
    if ((nearLeft || nearRight) && (nearTop || nearBottom)) {
      const cx = nearLeft ? rect.x + radius : rect.x + rect.w - radius;
      const cy = nearTop ? rect.y + radius : rect.y + rect.h - radius;
      if ((x - cx) ** 2 + (y - cy) ** 2 > radius ** 2) continue;
    }
    const offset = (y * width + x) * 4;
    target[offset] = fill[0];
    target[offset + 1] = fill[1];
    target[offset + 2] = fill[2];
    target[offset + 3] = alphaByte;
  }
}

/**
 * Recheck the area that will actually hold translated text. If the first pass
 * left source ink there, expand across the row runs and erase again. When the
 * second pass still cannot clear the texture, report the block so callers can
 * skip drawing instead of stacking text on top of unerased glyphs.
 */
export function postEraseRecheck(
  source: ImageDataLike,
  erased: GroupEraseResult,
  block: TextBlock,
  textRect: Rect,
  options: EraseOptions = {}
): PostEraseRecheck {
  const inverted = block.inverted ?? false;
  const band = clampRect(expandRect(textRect, 2), source.width, source.height);
  const residualBefore = darkPixelsInRect(erased.imageData, band, inverted);
  const initialInkBBox = darkPixelBBoxInRect(erased.imageData, band, inverted);
  if (residualBefore.pct <= 2 && residualBefore.pixels <= 8) return { retried: false, postEraseResidual: residualBefore.pct, postEraseResidualPixels: residualBefore.pixels, inkBBox: initialInkBBox, skipped: false, result: erased };
  const runRect = sourceInkRunRect(source, band, inverted);
  const expanded = runRect ? unionRects(band, expandRect(runRect, 2)) : band;
  const second = eraseBlocks(source, [{ ...block, eraseRect: expanded }], options, expanded);
  const residualAfter = darkPixelsInRect(second.imageData, band, inverted);
  const inkBBox = darkPixelBBoxInRect(second.imageData, band, inverted);
  if (residualAfter.pct > 5 || residualAfter.pixels > 8) {
    return {
      retried: true,
      postEraseResidual: residualAfter.pct,
      postEraseResidualPixels: residualAfter.pixels,
      inkBBox,
      skipped: true,
      result: { ...second, skippedBlocks: [...second.skippedBlocks, { blockId: block.id, reason: "erase-residual" }] }
    };
  }
  return { retried: true, postEraseResidual: residualAfter.pct, postEraseResidualPixels: residualAfter.pixels, inkBBox, skipped: false, result: second };
}

function darkPixelsInRect(image: ImageDataLike, rect: Rect, inverted: boolean): { pct: number; pixels: number } {
  const x0 = Math.max(0, Math.floor(rect.x));
  const y0 = Math.max(0, Math.floor(rect.y));
  const x1 = Math.min(image.width, Math.ceil(rect.x + rect.w));
  const y1 = Math.min(image.height, Math.ceil(rect.y + rect.h));
  if (x1 <= x0 || y1 <= y0) return { pct: 0, pixels: 0 };
  let dark = 0;
  let total = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    total++;
    if (isInk(readPixel(image, x, y), 175, inverted)) dark++;
  }
  return { pct: total ? (dark / total) * 100 : 0, pixels: dark };
}

function darkPixelBBoxInRect(image: ImageDataLike, rect: Rect, inverted: boolean): Rect | undefined {
  const x0 = Math.max(0, Math.floor(rect.x));
  const y0 = Math.max(0, Math.floor(rect.y));
  const x1 = Math.min(image.width, Math.ceil(rect.x + rect.w));
  const y1 = Math.min(image.height, Math.ceil(rect.y + rect.h));
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = -1;
  let maxY = -1;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    if (!isInk(readPixel(image, x, y), 175, inverted)) continue;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  return maxX < 0 ? undefined : { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

function sourceInkRunRect(source: ImageDataLike, band: Rect, inverted: boolean): Rect | null {
  const y0 = Math.max(0, Math.floor(band.y));
  const y1 = Math.min(source.height, Math.ceil(band.y + band.h));
  let minX = Number.POSITIVE_INFINITY;
  let maxX = -1;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = -1;
  for (let y = y0; y < y1; y++) {
    let rowMin = Number.POSITIVE_INFINITY;
    let rowMax = -1;
    for (let x = 0; x < source.width; x++) if (isInk(readPixel(source, x, y), 175, inverted)) {
      if (x < rowMin) rowMin = x;
      if (x > rowMax) rowMax = x;
    }
    if (rowMax < 0) continue;
    if (rowMin < minX) minX = rowMin;
    if (rowMax > maxX) maxX = rowMax;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  if (maxX < 0) return null;
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

function measureExpandedResidual(source: ImageDataLike, output: ImageDataLike, blocks: TextBlock[], region: Rect, pageInkMask?: PageInkMask): number {
  if (!blocks.length) return 0;
  const x0 = Math.max(0, Math.floor(region.x));
  const y0 = Math.max(0, Math.floor(region.y));
  const x1 = Math.min(source.width, Math.ceil(region.x + region.w));
  const y1 = Math.min(source.height, Math.ceil(region.y + region.h));
  if (x1 <= x0 || y1 <= y0) return 0;
  const scale = 2;
  const smallWidth = Math.ceil((x1 - x0) / scale);
  const smallHeight = Math.ceil((y1 - y0) / scale);
  const sourceDarkMask = new Uint8Array(smallWidth * smallHeight);
  const outputDarkMask = new Uint8Array(sourceDarkMask.length);
  const sourceLightMask = new Uint8Array(sourceDarkMask.length);
  const outputLightMask = new Uint8Array(sourceDarkMask.length);
  for (let sy = 0; sy < smallHeight; sy++) for (let sx = 0; sx < smallWidth; sx++) {
    let sourceInk = 0;
    let outputInk = 0;
    for (let oy = 0; oy < scale; oy++) for (let ox = 0; ox < scale; ox++) {
      const x = x0 + sx * scale + ox;
      const y = y0 + sy * scale + oy;
      if (x >= x1 || y >= y1) continue;
      const sourceOffset = (y * source.width + x) * 4;
      const outputOffset = (y * output.width + x) * 4;
      const sourceValue = (source.data[sourceOffset] ?? 0) * 0.299 + (source.data[sourceOffset + 1] ?? 0) * 0.587 + (source.data[sourceOffset + 2] ?? 0) * 0.114;
      const outputValue = (output.data[outputOffset] ?? 0) * 0.299 + (output.data[outputOffset + 1] ?? 0) * 0.587 + (output.data[outputOffset + 2] ?? 0) * 0.114;
      if (sourceValue < 175) sourceInk = 1;
      if (outputValue < 175) outputInk = 1;
    }
    let sourceLight = 0;
    let outputLight = 0;
    for (let oy = 0; oy < scale; oy++) for (let ox = 0; ox < scale; ox++) {
      const x = x0 + sx * scale + ox;
      const y = y0 + sy * scale + oy;
      if (x >= x1 || y >= y1) continue;
      const sourceOffset = (y * source.width + x) * 4;
      const outputOffset = (y * output.width + x) * 4;
      const sourceValue = (source.data[sourceOffset] ?? 0) * 0.299 + (source.data[sourceOffset + 1] ?? 0) * 0.587 + (source.data[sourceOffset + 2] ?? 0) * 0.114;
      const outputValue = (output.data[outputOffset] ?? 0) * 0.299 + (output.data[outputOffset + 1] ?? 0) * 0.587 + (output.data[outputOffset + 2] ?? 0) * 0.114;
      if (sourceValue > 80) sourceLight = 1;
      if (outputValue > 80) outputLight = 1;
    }
    const index = sy * smallWidth + sx;
    sourceDarkMask[index] = sourceInk;
    outputDarkMask[index] = outputInk;
    sourceLightMask[index] = sourceLight;
    outputLightMask[index] = outputLight;
  }
  const sourceDarkIntegral = buildIntegralImage(sourceDarkMask, smallWidth, smallHeight);
  const outputDarkIntegral = buildIntegralImage(outputDarkMask, smallWidth, smallHeight);
  const sourceLightIntegral = buildIntegralImage(sourceLightMask, smallWidth, smallHeight);
  const outputLightIntegral = buildIntegralImage(outputLightMask, smallWidth, smallHeight);
  let sourceInk = 0;
  let residual = 0;
  for (const block of blocks) {
    const rect = getEraseRect(source, block, pageInkMask);
    const rx0 = Math.max(0, Math.floor((rect.x - x0) / scale));
    const ry0 = Math.max(0, Math.floor((rect.y - y0) / scale));
    const rx1 = Math.min(smallWidth, Math.ceil((rect.x + rect.w - x0) / scale));
    const ry1 = Math.min(smallHeight, Math.ceil((rect.y + rect.h - y0) / scale));
    const sourceIntegral = block.inverted ? sourceLightIntegral : sourceDarkIntegral;
    const outputIntegral = block.inverted ? outputLightIntegral : outputDarkIntegral;
    const sourceCount = integralRect(sourceIntegral, smallWidth, rx0, ry0, rx1, ry1);
    const residualCount = integralRect(outputIntegral, smallWidth, rx0, ry0, rx1, ry1);
    sourceInk += sourceCount;
    residual += residualCount;
  }
  return sourceInk ? residual / sourceInk * 100 : 0;
}

function buildIntegralImage(mask: Uint8Array, width: number, height: number): Uint32Array {
  const integral = new Uint32Array((width + 1) * (height + 1));
  for (let y = 0; y < height; y++) {
    let row = 0;
    for (let x = 0; x < width; x++) {
      row += mask[y * width + x] ?? 0;
      const index = (y + 1) * (width + 1) + x + 1;
      integral[index] = integral[index - (width + 1)] + row;
    }
  }
  return integral;
}

function integralRect(integral: Uint32Array, width: number, x0: number, y0: number, x1: number, y1: number): number {
  if (x1 <= x0 || y1 <= y0) return 0;
  const stride = width + 1;
  const value = integral[y1 * stride + x1] - integral[y0 * stride + x1] - integral[y1 * stride + x0] + integral[y0 * stride + x0];
  return value;
}

export function applyEraseLayer(target: ImageDataLike, source: ImageDataLike, mask: Uint8Array, fill: [number, number, number]): void {
  for (let index = 0; index < mask.length; index++) if (mask[index]) {
    const offset = index * 4;
    target.data[offset] = fill[0];
    target.data[offset + 1] = fill[1];
    target.data[offset + 2] = fill[2];
    target.data[offset + 3] = source.data[offset + 3] ?? 255;
  }
}

function cloneImage(source: ImageDataLike): ImageDataLike { return { width: source.width, height: source.height, data: new Uint8ClampedArray(source.data) }; }
function readPixel(source: ImageDataLike, x: number, y: number): [number, number, number] { const index = (y * source.width + x) * 4; return [source.data[index] ?? 0, source.data[index + 1] ?? 0, source.data[index + 2] ?? 0]; }
function isInk(pixel: [number, number, number], threshold: number, inverted: boolean): boolean { const value = pixel[0] * 0.299 + pixel[1] * 0.587 + pixel[2] * 0.114; return inverted ? value > threshold : value < threshold; }

function analyzeEraseRegion(source: ImageDataLike, rect: Rect): FlatnessAnalysis {
  const clipped = clampRect(rect, source.width, source.height);
  const width = Math.max(0, Math.ceil(clipped.w));
  const height = Math.max(0, Math.ceil(clipped.h));
  if (!width || !height) return { flat: false, brightnessStd: Number.POSITIVE_INFINITY, edgeRatio: 1, reason: "not-flat" };
  const pixels: Array<[number, number, number]> = [];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) pixels.push(readPixel(source, Math.floor(clipped.x) + x, Math.floor(clipped.y) + y));
  return analyzeFlatness(pixels, detectThinLineArt(pixels, width, height), width, height);
}

export interface FlatnessAnalysis { flat: boolean; brightnessStd: number; edgeRatio: number; reason?: "not-flat" | "third-color" | "line-crossing"; }

export function analyzeFlatness(pixels: Array<[number, number, number]>, lineArtMask: Uint8Array, width: number, height: number): FlatnessAnalysis {
  const lumas: number[] = [];
  const usablePixels: Array<[number, number, number]> = [];
  for (let index = 0; index < pixels.length; index++) if (!lineArtMask[index]) {
    const pixel = pixels[index] ?? [0, 0, 0];
    lumas.push(luma(pixel));
    usablePixels.push(pixel);
  }
  if (lumas.length < 8) return { flat: false, brightnessStd: Number.POSITIVE_INFINITY, edgeRatio: 1, reason: "not-flat" };
  const mean = lumas.reduce((sum, value) => sum + value, 0) / lumas.length;
  const brightnessStd = standardDeviation(lumas, mean);
  const histogram = new Map<string, { count: number; pixel: [number, number, number] }>();
  for (const pixel of usablePixels) {
    const quantized = quantizeColor(pixel);
    const key = quantized.join(",");
    const entry = histogram.get(key);
    if (entry) entry.count++;
    else histogram.set(key, { count: 1, pixel: quantized });
  }
  const tones = [...histogram.values()].sort((a, b) => b.count - a.count);
  const total = usablePixels.length;
  const first = tones[0];
  const second = tones[1];
  const thirdRatio = (tones[2]?.count ?? 0) / total;
  if (first && second && first.count / total + second.count / total >= 0.85 && Math.abs(luma(first.pixel) - luma(second.pixel)) > 60 && thirdRatio > 0.05) {
    return { flat: false, brightnessStd, edgeRatio: 1, reason: "third-color" };
  }
  const center = median(lumas);
  const background = lumas.map((value) => Math.abs(value - center) <= 20);
  const backgroundCount = background.filter(Boolean).length;
  const dominant = backgroundCount / lumas.length >= 0.7;
  const backgroundStd = dominant ? standardDeviation(lumas.filter((_value, index) => background[index])) : brightnessStd;
  let edgePixels = 0;
  let comparablePixels = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const index = y * width + x;
    if (lineArtMask[index] || (dominant && !background[index])) continue;
    const value = luma(pixels[index] ?? [0, 0, 0]);
    let edge = false;
    for (const [nx, ny] of [[x + 1, y], [x, y + 1]] as const) {
      if (nx >= width || ny >= height) continue;
      const neighbor = ny * width + nx;
      if (lineArtMask[neighbor] || (dominant && !background[neighbor])) continue;
      comparablePixels++;
      if (Math.abs(value - luma(pixels[neighbor] ?? [0, 0, 0])) > 20) edge = true;
    }
    if (edge) edgePixels++;
  }
  const edgeRatio = comparablePixels ? edgePixels / comparablePixels : 1;
  if (backgroundStd <= 10 && edgeRatio < 0.02) return { flat: true, brightnessStd, edgeRatio };

  if (!first || !second) return { flat: false, brightnessStd, edgeRatio, reason: "not-flat" };
  const firstRatio = first.count / total;
  const secondRatio = second.count / total;
  const coverage = firstRatio + secondRatio;
  const luminanceDelta = Math.abs(luma(first.pixel) - luma(second.pixel));
  const minorityRatio = Math.min(firstRatio, secondRatio);
  if (thirdRatio > 0.05) return { flat: false, brightnessStd, edgeRatio, reason: "third-color" };
  if (coverage >= 0.85 && luminanceDelta > 60 && minorityRatio <= 0.35) return { flat: true, brightnessStd, edgeRatio };
  return { flat: false, brightnessStd, edgeRatio, reason: edgeRatio >= 0.02 ? "line-crossing" : "not-flat" };
}

function quantizeColor(pixel: [number, number, number]): [number, number, number] {
  return pixel.map((value) => Math.min(255, Math.round(value / 16) * 16)) as [number, number, number];
}

function detectThinLineArt(pixels: Array<[number, number, number]>, width: number, height: number): Uint8Array {
  const output = new Uint8Array(pixels.length);
  const dark = (index: number): boolean => luma(pixels[index] ?? [255, 255, 255]) < 100;
  const horizontalRows: number[] = [];
  for (let y = 0; y < height; y++) {
    let run = 0;
    let longest = 0;
    for (let x = 0; x < width; x++) {
      run = dark(y * width + x) ? run + 1 : 0;
      longest = Math.max(longest, run);
    }
    if (longest >= Math.ceil(width * 0.8)) horizontalRows.push(y);
  }
  markThinRuns(horizontalRows, 2, (row) => {
    let run = 0;
    for (let x = 0; x < width; x++) {
      if (dark(row * width + x)) run++;
      else { if (run >= Math.ceil(width * 0.8)) for (let offset = 1; offset <= run; offset++) output[row * width + x - offset] = 1; run = 0; }
    }
    if (run >= Math.ceil(width * 0.8)) for (let offset = 1; offset <= run; offset++) output[row * width + width - offset] = 1;
  });
  const verticalColumns: number[] = [];
  for (let x = 0; x < width; x++) {
    let run = 0;
    let longest = 0;
    for (let y = 0; y < height; y++) {
      run = dark(y * width + x) ? run + 1 : 0;
      longest = Math.max(longest, run);
    }
    if (longest >= Math.ceil(height * 0.8)) verticalColumns.push(x);
  }
  markThinRuns(verticalColumns, 2, (column) => {
    let run = 0;
    for (let y = 0; y < height; y++) {
      if (dark(y * width + column)) run++;
      else { if (run >= Math.ceil(height * 0.8)) for (let offset = 1; offset <= run; offset++) output[(y - offset) * width + column] = 1; run = 0; }
    }
    if (run >= Math.ceil(height * 0.8)) for (let offset = 1; offset <= run; offset++) output[(height - offset) * width + column] = 1;
  });
  return output;
}

function markThinRuns(indices: number[], maxThickness: number, mark: (index: number) => void): void {
  let start = 0;
  while (start < indices.length) {
    let end = start;
    while (end + 1 < indices.length && indices[end + 1] === indices[end] + 1) end++;
    if (end - start + 1 <= maxThickness) for (let index = start; index <= end; index++) mark(indices[index] as number);
    start = end + 1;
  }
}

function sampleBackgroundRegion(pixels: Array<[number, number, number]>, ink: Uint8Array, lineArtMask: Uint8Array, inverted: boolean): [number, number, number] {
  const values = pixels.filter((_pixel, index) => !ink[index] && !lineArtMask[index]);
  if (!values.length) return inverted ? [24, 24, 24] : [240, 240, 240];
  return [0, 1, 2].map((channel) => median(values.map((pixel) => pixel[channel]))) as [number, number, number];
}

function luma(pixel: [number, number, number]): number { return pixel[0] * 0.299 + pixel[1] * 0.587 + pixel[2] * 0.114; }
function standardDeviation(values: number[], mean = values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length)): number {
  return Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / Math.max(1, values.length));
}
function sampleBackgroundRing(source: ImageDataLike, block: TextBlock, threshold: number, targetRect = block.layoutRect ?? block.anchorRect ?? block.rect): [number, number, number] {
  const values: Array<[number, number, number]> = [];
  const x0 = Math.max(0, Math.floor(targetRect.x - 6));
  const y0 = Math.max(0, Math.floor(targetRect.y - 6));
  const x1 = Math.min(source.width, Math.ceil(targetRect.x + targetRect.w + 6));
  const y1 = Math.min(source.height, Math.ceil(targetRect.y + targetRect.h + 6));
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const dx = x < targetRect.x ? targetRect.x - x : x >= targetRect.x + targetRect.w ? x - (targetRect.x + targetRect.w - 1) : 0;
    const dy = y < targetRect.y ? targetRect.y - y : y >= targetRect.y + targetRect.h ? y - (targetRect.y + targetRect.h - 1) : 0;
    const distance = Math.max(dx, dy);
    if (distance < 2 || distance > 6) continue;
    const pixel = readPixel(source, x, y);
    if (!isInk(pixel, threshold, block.inverted)) values.push(pixel);
  }
  if (!values.length) return block.inverted ? [24, 24, 24] : [240, 240, 240];
  return [0, 1, 2].map((channel) => median(values.map((pixel) => pixel[channel]))) as [number, number, number];
}
function median(values: number[]): number { const sorted = [...values].sort((a, b) => a - b); return sorted.length ? Math.round(sorted[Math.floor(sorted.length / 2)]) : 0; }
function area(rect: Rect): number { return Math.max(0, rect.w) * Math.max(0, rect.h); }
function clippedArea(rect: Rect, width: number, height: number): number {
  const x0 = Math.max(0, rect.x);
  const y0 = Math.max(0, rect.y);
  const x1 = Math.min(width, rect.x + rect.w);
  const y1 = Math.min(height, rect.y + rect.h);
  return Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
}
function expandRect(rect: Rect, padding: number): Rect { return { x: rect.x - padding, y: rect.y - padding, w: rect.w + padding * 2, h: rect.h + padding * 2 }; }
function clampRect(rect: Rect, width: number, height: number): Rect {
  const x0 = Math.max(0, rect.x);
  const y0 = Math.max(0, rect.y);
  const x1 = Math.min(width, rect.x + rect.w);
  const y1 = Math.min(height, rect.y + rect.h);
  return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
}
function insideRect(rect: Rect, x: number, y: number): boolean { return x >= rect.x && x < rect.x + rect.w && y >= rect.y && y < rect.y + rect.h; }
function unionBlocks(blocks: TextBlock[]): Rect {
  if (!blocks.length) return { x: 0, y: 0, w: 0, h: 0 };
  const rects = blocks.map((block) => block.layoutRect ?? block.anchorRect ?? block.rect);
  const x0 = Math.min(...rects.map((rect) => rect.x));
  const y0 = Math.min(...rects.map((rect) => rect.y));
  const x1 = Math.max(...rects.map((rect) => rect.x + rect.w));
  const y1 = Math.max(...rects.map((rect) => rect.y + rect.h));
  return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
}
function unionRects(left: Rect, right: Rect): Rect {
  const x0 = Math.min(left.x, right.x);
  const y0 = Math.min(left.y, right.y);
  const x1 = Math.max(left.x + left.w, right.x + right.w);
  const y1 = Math.max(left.y + left.h, right.y + right.h);
  return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
}

function pageMayContainInk(mask: PageInkMask | undefined, x: number, y: number, threshold: number, inverted: boolean): boolean {
  if (!mask) return true;
  const index = Math.min(mask.height - 1, Math.max(0, Math.floor(y / mask.scale))) * mask.width + Math.min(mask.width - 1, Math.max(0, Math.floor(x / mask.scale)));
  return inverted ? (mask.max[index] ?? 0) > threshold : (mask.data[index] ?? 0) !== 0;
}

function expandedEraseRect(source: ImageDataLike, block: TextBlock, pageInkMask?: PageInkMask): Rect {
  const layout = block.layoutRect ?? block.anchorRect ?? block.rect;
  if (layout !== block.rect) block = { ...block, rect: layout, strokeMask: { ...block.strokeMask, bounds: layout } };
  const threshold = block.inverted ? 80 : 175;
  const lineHeight = Math.max(1, block.rect.h / Math.max(1, block.lineCount || 1));
  if (block.rect.h >= 6 && block.rect.w / lineHeight < 6) return block.rect;
  if (block.rect.h >= 6) return legacyExpandedEraseRect(source, block, threshold, lineHeight, pageInkMask);
  const inkTone = sampleInkTone(source, block, threshold);
  const bandY0 = Math.max(0, Math.floor(block.rect.y - lineHeight * 1.5));
  const bandY1 = Math.min(source.height, Math.ceil(block.rect.y + block.rect.h + lineHeight * 1.5));
  if (!hasInkInBand(source, block, threshold, bandY0, bandY1)) return block.rect;
  if (area(block.rect) > source.width * source.height * 0.3 || !hasExternalInk(source, block, threshold, inkTone, bandY0, bandY1)) return block.rect;
  const blankRun = Math.max(2, Math.ceil(lineHeight * 2));
  const leftEdge = Math.max(0, Math.floor(block.rect.x));
  const rightEdge = Math.min(source.width, Math.ceil(block.rect.x + block.rect.w));
  const sideLimit = Math.max(0, block.rect.w * 2.5);
  const leftLimit = Math.max(0, Math.floor(leftEdge - sideLimit));
  const rightLimit = Math.min(source.width, Math.ceil(rightEdge + sideLimit));
  const columnStats = (x: number): { hasInk: boolean; nearWhiteRatio: number } => {
    let ink = 0;
    let nearWhite = 0;
    for (let y = bandY0; y < bandY1; y++) {
      const pixel = readPixel(source, x, y);
      if (isInk(pixel, threshold, block.inverted) && sameInkTone(pixel, inkTone)) ink++;
      if (luma(pixel) >= 245) nearWhite++;
    }
    const bandHeight = Math.max(1, bandY1 - bandY0);
    return { hasInk: ink > 0, nearWhiteRatio: nearWhite / bandHeight };
  };
  const panelBorder = (x: number): boolean => isPanelBorderColumn(source, x, bandY0, bandY1, threshold, block.inverted);
  let left = leftEdge;
  let blanks = 0;
  let nearWhiteRun = 0;
  while (left > leftLimit) {
    const candidate = left - 1;
    if (panelBorder(candidate)) break;
    const stats = columnStats(candidate);
    if (stats.hasInk) blanks = 0;
    else blanks++;
    if (!stats.hasInk && stats.nearWhiteRatio > 0.9) nearWhiteRun++;
    else nearWhiteRun = 0;
    if (blanks >= blankRun || nearWhiteRun >= blankRun) break;
    left = candidate;
  }
  let right = rightEdge;
  blanks = 0;
  nearWhiteRun = 0;
  while (right < rightLimit) {
    const candidate = right;
    if (panelBorder(candidate)) break;
    const stats = columnStats(candidate);
    if (stats.hasInk) blanks = 0;
    else blanks++;
    if (!stats.hasInk && stats.nearWhiteRatio > 0.9) nearWhiteRun++;
    else nearWhiteRun = 0;
    if (blanks >= blankRun || nearWhiteRun >= blankRun) break;
    right = candidate + 1;
  }
  const maxWidth = Math.max(block.rect.w, Math.floor(source.width * 0.8));
  if (right - left > maxWidth) {
    const center = (leftEdge + rightEdge) / 2;
    left = Math.max(0, Math.floor(center - maxWidth / 2));
    right = Math.min(source.width, Math.ceil(left + maxWidth));
  }
  const vertical = inkRowRange(source, block, left, right, threshold, inkTone, lineHeight);
  return { x: left, y: vertical?.y ?? block.rect.y, w: Math.max(0, right - left), h: vertical?.h ?? block.rect.h };
}

function legacyExpandedEraseRect(source: ImageDataLike, block: TextBlock, threshold: number, lineHeight: number, pageInkMask?: PageInkMask): Rect {
  const inkTone = sampleInkTone(source, block, threshold);
  const blankRun = Math.max(2, Math.ceil(lineHeight * 2));
  const bandY0 = Math.max(0, Math.floor(block.rect.y - lineHeight * 1.5));
  const bandY1 = Math.min(source.height, Math.ceil(block.rect.y + block.rect.h + lineHeight * 1.5));
  const hasInk = (x: number): boolean => {
    for (let y = bandY0; y < bandY1; y++) {
      const pixel = readPixel(source, x, y);
      if (isInk(pixel, threshold, block.inverted) && sameInkTone(pixel, inkTone)) return true;
    }
    return false;
  };
  const maxWidth = Math.max(block.rect.w, source.width * 0.8);
  let left = Math.max(0, Math.floor(block.rect.x));
  let blanks = 0;
  while (left > 0 && block.rect.x + block.rect.w - left < maxWidth) {
    left--;
    if (hasInk(left)) blanks = 0;
    else if (++blanks >= blankRun) { left += blanks; break; }
  }
  let right = Math.min(source.width, Math.ceil(block.rect.x + block.rect.w));
  blanks = 0;
  while (right < source.width && right - block.rect.x < maxWidth) {
    if (hasInk(right)) blanks = 0;
    else if (++blanks >= blankRun) { right -= blanks - 1; break; }
    right++;
  }
  if (right - left > maxWidth) {
    const center = (block.rect.x + block.rect.x + block.rect.w) / 2;
    left = Math.max(0, Math.floor(center - maxWidth / 2));
    right = Math.min(source.width, Math.ceil(left + maxWidth));
  }
  const vertical = inkRowRange(source, block, left, right, threshold, inkTone, lineHeight);
  return { x: left, y: vertical?.y ?? block.rect.y, w: Math.max(0, right - left), h: vertical?.h ?? block.rect.h };
}

function isPanelBorderColumn(source: ImageDataLike, x: number, y0: number, y1: number, threshold: number, inverted: boolean): boolean {
  if (x < 0 || x >= source.width || y1 <= y0) return false;
  let longest = 0;
  let run = 0;
  for (let y = y0; y < y1; y++) {
    if (isInk(readPixel(source, x, y), threshold, inverted)) {
      run++;
      longest = Math.max(longest, run);
    } else run = 0;
  }
  return longest >= Math.max(4, Math.ceil((y1 - y0) * 0.8));
}

function hasInkInBand(source: ImageDataLike, block: TextBlock, threshold: number, y0: number, y1: number): boolean {
  const x0 = Math.max(0, Math.floor(block.rect.x));
  const x1 = Math.min(source.width, Math.ceil(block.rect.x + block.rect.w));
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    if (isInk(readPixel(source, x, y), threshold, block.inverted)) return true;
  }
  return false;
}

function hasExternalInk(source: ImageDataLike, block: TextBlock, threshold: number, tone: [number, number, number] | undefined, y0: number, y1: number): boolean {
  const left = Math.max(0, Math.floor(block.rect.x));
  const right = Math.min(source.width, Math.ceil(block.rect.x + block.rect.w));
  for (let y = y0; y < y1; y++) {
    for (let x = 0; x < left; x++) {
      const pixel = readPixel(source, x, y);
      if (isInk(pixel, threshold, block.inverted) && sameInkTone(pixel, tone)) return true;
    }
    for (let x = right; x < source.width; x++) {
      const pixel = readPixel(source, x, y);
      if (isInk(pixel, threshold, block.inverted) && sameInkTone(pixel, tone)) return true;
    }
  }
  return false;
}

function inkRowRange(source: ImageDataLike, block: TextBlock, x0: number, x1: number, threshold: number, inkTone: [number, number, number] | undefined, lineHeight: number): { y: number; h: number } | undefined {
  const scanX0 = Math.max(0, Math.floor(x0 - 4));
  const scanX1 = Math.min(source.width, Math.ceil(x1 + 4));
  const scanY0 = Math.max(0, Math.floor(block.rect.y - lineHeight * 1.5));
  const scanY1 = Math.min(source.height, Math.ceil(block.rect.y + block.rect.h + lineHeight * 1.5));
  const rows: number[] = [];
  for (let y = scanY0; y < scanY1; y++) {
    let count = 0;
    for (let x = scanX0; x < scanX1; x++) {
      const pixel = readPixel(source, x, y);
      if (isInk(pixel, threshold, block.inverted) && sameInkTone(pixel, inkTone)) count++;
    }
    if (count >= 2) rows.push(y);
  }
  if (!rows.length) return undefined;
  const minY = Math.max(0, Math.min(...rows) - 2);
  const maxY = Math.min(source.height - 1, Math.max(...rows) + 2);
  return { y: minY, h: Math.max(1, maxY - minY + 1) };
}

function sampleInkTone(source: ImageDataLike, block: TextBlock, threshold: number): [number, number, number] | undefined {
  const values: Array<[number, number, number]> = [];
  const x0 = Math.max(0, Math.floor(block.rect.x));
  const y0 = Math.max(0, Math.floor(block.rect.y));
  const x1 = Math.min(source.width, Math.ceil(block.rect.x + block.rect.w));
  const y1 = Math.min(source.height, Math.ceil(block.rect.y + block.rect.h));
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const pixel = readPixel(source, x, y);
    if (isInk(pixel, threshold, block.inverted)) values.push(pixel);
  }
  if (!values.length) return undefined;
  return [0, 1, 2].map((channel) => median(values.map((pixel) => pixel[channel]))) as [number, number, number];
}

function sameInkTone(pixel: [number, number, number], tone: [number, number, number] | undefined): boolean {
  if (!tone) return true;
  return Math.hypot(pixel[0] - tone[0], pixel[1] - tone[1], pixel[2] - tone[2]) <= 72;
}
function openingDownsampled(input: Uint8Array, width: number, height: number, size: number): Uint8Array {
  const scale = 2;
  const smallWidth = Math.ceil(width / scale);
  const smallHeight = Math.ceil(height / scale);
  const small = new Uint8Array(smallWidth * smallHeight);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (input[y * width + x]) small[Math.floor(y / scale) * smallWidth + Math.floor(x / scale)] = 1;
  return opening(small, smallWidth, smallHeight, Math.max(1, Math.ceil(size / scale)));
}
function opening(input: Uint8Array, width: number, height: number, size: number): Uint8Array { return dilate(erode(input, width, height, size), width, height, size); }
function erode(input: Uint8Array, width: number, height: number, size: number): Uint8Array {
  const output = new Uint8Array(input.length); const radius = Math.floor(size / 2);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    let keep = 1;
    for (let oy = -radius; oy <= radius && keep; oy++) for (let ox = -radius; ox <= radius; ox++) { const nx = x + ox, ny = y + oy; if (nx < 0 || ny < 0 || nx >= width || ny >= height || !input[ny * width + nx]) { keep = 0; break; } }
    output[y * width + x] = keep;
  }
  return output;
}
function dilate(input: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  return expandMask(input, width, height, radius);
}

/** Square max filter implemented as two sliding box passes. */
function expandMask(input: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  if (radius <= 0) return new Uint8Array(input);
  const horizontal = new Uint8Array(input.length);
  for (let y = 0; y < height; y++) {
    let count = 0;
    for (let x = 0; x < width + radius; x++) {
      const addX = x;
      if (addX < width && input[y * width + addX]) count++;
      const removeX = x - radius * 2 - 1;
      if (removeX >= 0 && input[y * width + removeX]) count--;
      if (x >= radius && x - radius < width) horizontal[y * width + x - radius] = count > 0 ? 1 : 0;
    }
  }
  const output = new Uint8Array(input.length);
  for (let x = 0; x < width; x++) {
    let count = 0;
    for (let y = 0; y < height + radius; y++) {
      const addY = y;
      if (addY < height && horizontal[addY * width + x]) count++;
      const removeY = y - radius * 2 - 1;
      if (removeY >= 0 && horizontal[removeY * width + x]) count--;
      if (y >= radius && y - radius < height) output[(y - radius) * width + x] = count > 0 ? 1 : 0;
    }
  }
  return output;
}

function maskTextRowsByStrokeCount(input: Uint8Array, width: number, height: number, x0: number, y0: number, rect: Rect): Uint8Array {
  const output = new Uint8Array(input.length);
  for (let y = 0; y < height; y++) {
    const absoluteY = y + y0;
    if (absoluteY < rect.y || absoluteY >= rect.y + rect.h) continue;
    let strokes = 0;
    let inStroke = false;
    for (let x = 0; x < width; x++) {
      const absoluteX = x + x0;
      const ink = absoluteX >= rect.x && absoluteX < rect.x + rect.w && input[y * width + x] !== 0;
      if (ink && !inStroke) strokes++;
      inStroke = ink;
    }
    if (strokes < 2) continue;
    for (let x = 0; x < width; x++) {
      const absoluteX = x + x0;
      if (absoluteX >= rect.x && absoluteX < rect.x + rect.w) output[y * width + x] = input[y * width + x];
    }
  }
  return output;
}

function paperSpread(pixels: Array<[number, number, number]>, ink: Uint8Array): number {
  const lumas: number[] = [];
  for (let index = 0; index < ink.length; index++) {
    if (ink[index]) continue;
    const [r, g, b] = pixels[index] ?? [255, 255, 255];
    lumas.push(0.299 * r + 0.587 * g + 0.114 * b);
  }
  if (lumas.length < 8) return 0;
  const mean = lumas.reduce((sum, value) => sum + value, 0) / lumas.length;
  const variance = lumas.reduce((sum, value) => sum + (value - mean) ** 2, 0) / lumas.length;
  return Math.sqrt(variance);
}
