import { pageLettering, setLetteringContrast } from "../style/lettering.js";
import { blockInkMask, buildPageInkMask, canDrawAfterErase, clampPlateRect, drawErasePlate, drawMaskPlate, eraseBlocks, getEraseRect, postEraseRecheck, type GroupEraseResult, type PageInkMask } from "../render/erase.js";
import { fitText, fitVisionText, readableFontRange, shouldPreferHorizontalNarrow, validateGlyphLayout, type TypesetResult } from "../render/typeset.js";
import { appendOrphanGroups, ensureTextRectInBlock, eraseRect, expandRect, groupTranslationEntries, unionRect, type TranslationGroup } from "../render/groups.js";
import { chooseEraseResidualFallback, dedupeTranslationEntries, renderDuplicateIds } from "../render/dedupe.js";
import { dialogueLayoutRect, enclosedDialogueRect, isCreditLine, isLikelySmallLabel, safePlateFill, whiteBubbleRect } from "../render/quality.js";
import { isPlaceholderTranslation } from "../providers/response.js";
import type { ImageDataLike } from "../detect/detect.js";
import type { EntryStyle, EraseStageTimings, Rect, RenderGroupDebug, RenderStageTimings, TextBlock, TranslationEntry } from "../shared/contracts.js";
import type { ImageGeometry } from "./geometry.js";
import { getImageGeometry } from "./geometry.js";
import type { ImageEntry } from "./image-entry.js";

interface PlateCounts { maskPlates: number; rectPlates: number }

export interface RenderPageResult extends PlateCounts {
  entries: TranslationEntry[];
  renderPass: number;
  renderMs: number;
  parentPlates: number;
  forcedPlates: number;
  finalFallbacks: number;
  orphanGroups: number;
  skippedBlocks: Array<{ blockId: number; reason: string }>;
  stageTimings: RenderStageTimings;
  groups: RenderGroupDebug[];
}

export interface RenderPassState {
  renderedById: Map<number, TranslationEntry>;
  placedTextRects: Rect[];
  placedPlateRects: Rect[];
  parentPlates: number;
  skippedBlocks: Array<{ blockId: number; reason: string }>;
}

export function createRenderPassState(): RenderPassState {
  return {
    renderedById: new Map<number, TranslationEntry>(),
    placedTextRects: [],
    placedPlateRects: [],
    parentPlates: 0,
    skippedBlocks: []
  };
}

export function nextRenderPass(previous: number | undefined): number {
  return (previous ?? 0) + 1;
}

interface LayerSet {
  wrapper: HTMLDivElement;
  canvas: HTMLCanvasElement;
  visible: boolean;
  image: HTMLImageElement;
  resizeObserver?: ResizeObserver;
  loadHandler?: () => void;
  retryFrame?: number;
  retryStartedAt?: number;
  retryCancel?: () => void;
}

interface DrawCommand {
  layoutRect: Rect;
  typeset: TypesetResult;
  style: EntryStyle;
}

export interface LayerPositionStyles {
  wrapper: Rect;
  canvas: { left: number; top: number; width: number; height: number };
}

/** Remove stale page wrappers before attaching the latest render layer. */
export function replacePageLayer(root: HTMLDivElement, pageId: string, wrapper: HTMLDivElement): void {
  for (const child of Array.from(root.children)) {
    if (child.getAttribute("data-page-id") === pageId) child.remove();
  }
  wrapper.setAttribute("data-page-id", pageId);
  root.append(wrapper);
}

export function countPageLayerWrappers(root: HTMLDivElement, pageId: string): number {
  return Array.from(root.children).filter((child) => child.getAttribute("data-page-id") === pageId).length;
}

export function layerPositionStyles(geometry: ImageGeometry): LayerPositionStyles | undefined {
  const { contentRect, renderedRect } = geometry;
  if (contentRect.w <= 0 || contentRect.h <= 0 || renderedRect.w <= 0 || renderedRect.h <= 0) return undefined;
  return {
    wrapper: contentRect,
    canvas: {
      left: renderedRect.x - contentRect.x,
      top: renderedRect.y - contentRect.y,
      width: renderedRect.w,
      height: renderedRect.h
    }
  };
}

export interface TextRectPlacementCandidate {
  id: number;
  blockRect: Rect;
  textRect: Rect;
  fontSize: number;
  [key: string]: unknown;
}

export type TextRectPlacementResult<T extends TextRectPlacementCandidate> = T & {
  skipped: boolean;
  warning?: "layout-collision";
};

/** Return the style orientation that is safe for a detector block's geometry. */
export function resolveBlockOrientation(blockRect: Rect, orientation: "h" | "v"): "h" | "v" {
  return blockRect.h > 0 && blockRect.w / blockRect.h > 1.2 ? "h" : orientation;
}

function rectArea(rect: Rect): number { return Math.max(0, rect.w) * Math.max(0, rect.h); }

function isSkippedDuplicate(entry: TranslationEntry): boolean {
  return entry.status === "skipped" && !!entry.translatedText.trim() &&
    (entry.warning === "duplicate-line" || entry.warning === "duplicate-fragment" || entry.warning === "duplicate-region");
}

function overlapArea(left: Rect, right: Rect): number {
  return Math.max(0, Math.min(left.x + left.w, right.x + right.w) - Math.max(left.x, right.x)) * Math.max(0, Math.min(left.y + left.h, right.y + right.h) - Math.max(left.y, right.y));
}

function rectAspectRatio(rect: Rect): number {
  const width = Math.max(0, rect.w);
  const height = Math.max(0, rect.h);
  if (!width || !height) return Number.POSITIVE_INFINITY;
  return Math.max(width / height, height / width);
}

/** Keep the largest remaining strip of the text box beside a credit line.
 * A fully occupied box has no capacity and follows the usual overflow path. */
function avoidCredits(bounds: Rect, credits: readonly Rect[]): Rect {
  let box = bounds;
  for (const credit of credits) {
    if (!overlapArea(box, credit)) continue;
    const right = credit.x + credit.w + 2, bottom = credit.y + credit.h + 2;
    const strips = [
      { ...box, h: credit.y - box.y - 2 },
      { ...box, y: bottom, h: box.y + box.h - bottom },
      { ...box, w: credit.x - box.x - 2 },
      { ...box, x: right, w: box.x + box.w - right }
    ];
    box = strips.sort((a, b) => rectArea(b) - rectArea(a))[0];
    if (!rectArea(box)) return { ...bounds, w: 0, h: 0 };
  }
  return box;
}

function clampRectToPage(rect: Rect, width: number, height: number): Rect {
  const x = Math.min(width, Math.max(0, rect.x));
  const y = Math.min(height, Math.max(0, rect.y));
  return {
    x,
    y,
    w: Math.max(0, Math.min(width, rect.x + rect.w) - x),
    h: Math.max(0, Math.min(height, rect.y + rect.h) - y)
  };
}

function hasTrailingEllipsis(text: string): boolean {
  return /(?:…|\.{3})$/u.test(text.trim());
}

type Plate = { fullBlock: true; rect: Rect } | { fullBlock: false; block: Rect; rect: Rect | undefined; inverted: boolean };

function fallbackFill(inverted: boolean): [number, number, number] {
  return inverted ? [24, 24, 24] : [255, 255, 255];
}

/** Reserve only the rectangle that could actually be painted behind the translation. */
function planPlate(source: ImageDataLike, { rect: block, inverted }: TextBlock, text: Rect, bubble: Rect | undefined): Plate {
  if (bubble && !inverted) return { fullBlock: true, rect: bubble };
  return { fullBlock: false, block, inverted, rect: clampPlateRect(expandRect(text, 1), block, source) };
}

/** Fill square corners as well as the last row, before drawing any glyphs. */
function fillWhitePlate(target: Uint8ClampedArray, width: number, { x, y, w, h }: Rect): void {
  for (let row = y; row < y + h; row++) {
    const offset = (row * width + x) * 4;
    target.fill(255, offset, offset + w * 4);
  }
}

/** Restore the original paper under a rejected detector region. A broad region
 * may include confirmed dialogue, but the plate's extra margin is never exempt. */
function restoreSource(target: Uint8ClampedArray, source: ImageDataLike, rect: Rect, confirmed: readonly Rect[] = []): void {
  const { x, y, w, h } = clampRectToPage(rect, source.width, source.height);
  const spans = confirmed.filter(box => overlapArea(box, rect) > 0).sort((a, b) => a.x - b.x);
  const end = Math.ceil(x + w);
  for (let row = Math.floor(y); row < y + h; row++) {
    const offset = row * source.width;
    let left = Math.floor(x);
    for (const box of spans) {
      if (row < box.y || row >= box.y + box.h) continue;
      if (left < box.x) target.fill(0, (offset + left) * 4, (offset + Math.floor(box.x)) * 4);
      left = Math.max(left, Math.ceil(box.x + box.w));
      if (left >= end) break;
    }
    if (left < end) target.fill(0, (offset + left) * 4, (offset + end) * 4);
  }
}

/** Keep ink connected to the outside of a white panel, such as a curved
 * balloon outline. Do not follow artwork into the central lettering area. */
function dialogueOutline(source: ImageDataLike, rect: Rect): Set<number> {
  const { x, y, w, h } = rect;
  const outline = new Set<number>();
  const inset = Math.min(18, Math.ceil(Math.min(w, h) / 5));
  const edge = (callback: (col: number, row: number) => void) => {
    for (let col = 0; col < w; col++) { callback(col, 0); callback(col, h - 1); }
    for (let row = 0; row < h; row++) { callback(0, row); callback(w - 1, row); }
  };
  const depth = (col: number, row: number) => Math.min(col, row, w - 1 - col, h - 1 - row);
  const visit = (col: number, row: number) => {
    const d = depth(col, row);
    if (d < 0 || d >= inset) return;
    const pixel = (y + row) * source.width + x + col;
    const offset = pixel * 4;
    const pixels = source.data;
    if (299 * pixels[offset] + 587 * pixels[offset + 1] + 114 * pixels[offset + 2] <= 200_000) outline.add(pixel);
  };
  edge(visit);
  // Iteration visits newly discovered neighbours once, including diagonals.
  for (const pixel of outline) {
    const col = pixel % source.width - x, row = Math.floor(pixel / source.width) - y;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) visit(col + dx, row + dy);
  }
  if (!outline.size || Math.min(w, h) <= 2 * inset) return outline;

  // Preserve the paper outside a curved border too. Four-way paths cannot cross
  // diagonal ink. A path into the central lettering area means the edge is open.
  const seen = new Set<number>();
  edge((col, row) => {
    const seed = (y + row) * source.width + x + col;
    if (outline.has(seed) || seen.has(seed)) return;
    let open = false;
    const region = [seed];
    seen.add(seed);
    function step(c: number, r: number) {
      const d = depth(c, r);
      if (d < 0) return;
      if (d >= inset) { open = true; return; }
      const index = (y + r) * source.width + x + c;
      if (!outline.has(index) && !seen.has(index)) {
        seen.add(index);
        region.push(index);
      }
    }
    for (const pixel of region) {
      const c = pixel % source.width - x, r = Math.floor(pixel / source.width) - y;
      step(c - 1, r); step(c + 1, r); step(c, r - 1); step(c, r + 1);
    }
    if (!open) for (const pixel of region) outline.add(pixel);
  });
  return outline;
}

function outlineOverlap(outline: Set<number>, width: number, text: Rect): number {
  const gutter = Math.max(2, Math.round(width * 0.005));
  let count = 0;
  for (const pixel of outline) {
    const x = pixel % width, y = Math.floor(pixel / width);
    if (x >= text.x - gutter && x < text.x + text.w + gutter &&
        y >= text.y - gutter && y < text.y + text.h + gutter) count++;
  }
  return count;
}

/** A detector can return the end of a line separately from its parent sentence.
 * Limit the extra erase to that fragment and require a shared white background. */
function coverSentenceFragment(
  target: Uint8ClampedArray, source: ImageDataLike, fragment: Rect, parents: TextBlock[], counts: PlateCounts
): boolean {
  const area = rectArea(fragment);
  if (!area) return false;
  for (const parent of parents) {
    const bounds = parent.rect;
    if (area >= rectArea(bounds)) continue;
    if (overlapArea(bounds, fragment) >= area * 0.95) return true;
    if (area > rectArea(bounds) * 0.35 || overlapArea(bounds, fragment) < area * 0.65) continue;
    const combined = unionRect([bounds, fragment]);
    if (rectArea(combined) > rectArea(bounds) * 1.25 || !whiteBubbleRect(source, combined)) continue;
    // A second line above/below might be separate dialogue. Check only
    // the protruding horizontal strip, away from the dense parent text.
    if (combined.h !== bounds.h) continue;
    const strip = { ...fragment, x: combined.x < bounds.x ? combined.x : bounds.x + bounds.w, w: combined.w - bounds.w };
    const plate = whiteBubbleRect(source, expandRect(strip, 2));
    if (!plate) continue;
    fillWhitePlate(target, source.width, plate);
    counts.rectPlates++;
    return true;
  }
  return false;
}

function paintPlate(target: Uint8ClampedArray, source: ImageDataLike, counts: PlateCounts, plate: Plate,
  fill = fallbackFill(!plate.fullBlock && plate.inverted), mask?: Uint8Array): boolean {
  const { width, height } = source;
  if (plate.fullBlock) {
    fillWhitePlate(target, width, plate.rect);
    counts.rectPlates++;
  } else if (drawMaskPlate(target, width, height, mask ?? blockInkMask(source, plate.block, plate.inverted), fill, 2, plate.block)) {
    counts.maskPlates++;
  } else {
    if (!plate.rect) return false;
    drawErasePlate(target, width, height, plate.rect, fill, 1);
    counts.rectPlates++;
  }
  return true;
}

/** Cover parent ink once when only a truncated child translation was rendered. */
export function applyParentPlates(
  target: Uint8ClampedArray,
  source: ImageDataLike,
  blocks: TextBlock[],
  renderedById: Map<number, TranslationEntry>,
  counts: PlateCounts
): number {
  const blockById = new Map(blocks.map((block) => [block.id, block]));
  const renderedBlockIds = new Set([...renderedById.values()]
    .filter((entry) => entry.status === "translated")
    .map((entry) => entry.blockId));
  const platedParentIds = new Set<number>();
  for (const entry of renderedById.values()) {
    if (entry.status !== "translated" || !hasTrailingEllipsis(entry.translatedText)) continue;
    const child = blockById.get(entry.blockId);
    if (!child) continue;
    const childArea = rectArea(child.rect);
    if (!childArea) continue;
    const parent = blocks
      .filter((candidate) => candidate.id !== child.id && !renderedBlockIds.has(candidate.id))
      .filter((candidate) => {
        const parentArea = rectArea(candidate.rect);
        return parentArea >= childArea * 4
          && overlapArea(candidate.rect, child.rect) / childArea >= 0.9
          && rectAspectRatio(candidate.rect) <= 3;
      })
      .sort((left, right) => rectArea(left.rect) - rectArea(right.rect) || left.id - right.id)[0];
    if (!parent) continue;
    if (!platedParentIds.has(parent.id)) {
      const plate = planPlate(source, parent, entry.textRect, whiteBubbleRect(source, parent.rect));
      if (!paintPlate(target, source, counts, plate)) continue;
      platedParentIds.add(parent.id);
    }
    renderedById.set(entry.id, { ...entry, warning: "parent-plate" });
  }
  return platedParentIds.size;
}

function layoutCollision(left: Rect, right: Rect): boolean {
  const overlap = overlapArea(left, right);
  if (overlap <= 0) return false;
  return overlap / Math.max(1, Math.min(rectArea(left), rectArea(right))) > 0.25;
}

function moveInsideBlock(rect: Rect, block: Rect, dx: number, dy: number): Rect {
  const maxX = Math.max(block.x, block.x + block.w - rect.w);
  const maxY = Math.max(block.y, block.y + block.h - rect.h);
  return {
    x: Math.min(maxX, Math.max(block.x, rect.x + dx)),
    y: Math.min(maxY, Math.max(block.y, rect.y + dy)),
    w: rect.w,
    h: rect.h
  };
}

function placementOffsets(): Array<[number, number]> {
  const offsets: Array<[number, number]> = [[0, 0]];
  for (let step = 1; step <= 4; step++) {
    const distance = step * 8;
    offsets.push([distance, 0], [-distance, 0], [0, distance], [0, -distance]);
  }
  return offsets;
}

function tryPlace<T extends TextRectPlacementCandidate>(candidate: T, occupied: Rect[]): T | undefined {
  const seen = new Set<string>();
  for (const [dx, dy] of placementOffsets()) {
    const textRect = moveInsideBlock(candidate.textRect, candidate.blockRect, dx, dy);
    const key = `${textRect.x}:${textRect.y}:${textRect.w}:${textRect.h}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!occupied.some((rect) => layoutCollision(textRect, rect))) return { ...candidate, textRect };
  }
  return undefined;
}

/** Place page segments by area, moving them within their block before reducing font size. */
export function placeTextRectsLargestFirst<T extends TextRectPlacementCandidate>(
  candidates: T[],
  rerender?: (candidate: T, fontSize: number) => T,
  initialOccupied: Rect[] = []
): Array<TextRectPlacementResult<T>> {
  const occupied: Rect[] = [...initialOccupied];
  const results = new Map<number, TextRectPlacementResult<T>>();
  const ordered = [...candidates].sort((left, right) => rectArea(right.textRect) - rectArea(left.textRect) || left.id - right.id);
  for (const original of ordered) {
    let placed = tryPlace(original, occupied);
    if (!placed && rerender) {
      for (let step = 1; step <= 3 && !placed; step++) {
        const nextFontSize = Math.max(1, original.fontSize - step);
        placed = tryPlace(rerender(original, nextFontSize), occupied);
      }
    }
    if (placed) {
      occupied.push(placed.textRect);
      results.set(original.id, { ...placed, skipped: false });
    } else {
      results.set(original.id, { ...original, skipped: true, warning: "layout-collision" });
    }
  }
  return candidates.map((candidate) => results.get(candidate.id) ?? { ...candidate, skipped: true, warning: "layout-collision" });
}

export function gatePlaceholderEntries(entries: TranslationEntry[]): {
  renderable: TranslationEntry[];
  skipped: Array<TranslationEntry & { status: "skipped"; warning: "placeholder" }>;
  skippedBlocks: Array<{ blockId: number; reason: "placeholder" }>;
} {
  const renderable: TranslationEntry[] = [];
  const skipped: Array<TranslationEntry & { status: "skipped"; warning: "placeholder" }> = [];
  const skippedBlocks: Array<{ blockId: number; reason: "placeholder" }> = [];
  const skippedBlockIds = new Set<number>();
  for (const entry of entries) {
    if (!isPlaceholderTranslation(entry.translatedText)) {
      renderable.push(entry);
      continue;
    }
    const skippedEntry: TranslationEntry & { status: "skipped"; warning: "placeholder" } = { ...entry, status: "skipped", warning: "placeholder" };
    skipped.push(skippedEntry);
    if (!skippedBlockIds.has(entry.blockId)) {
      skippedBlockIds.add(entry.blockId);
      skippedBlocks.push({ blockId: entry.blockId, reason: "placeholder" });
    }
  }
  return { renderable, skipped, skippedBlocks };
}

// Bound the diagnostic without cutting a number or leaving invalid JSON.
function publishDrops(drops: Record<string, number[]>): void {
  if (!document.documentElement?.dataset) return;
  let json = JSON.stringify(drops);
  while (json.length > 4000) {
    const longest = Object.values(drops).reduce((a, b) => a.length >= b.length ? a : b);
    longest.length = Math.floor(longest.length / 2);
    json = JSON.stringify(drops);
  }
  document.documentElement.dataset.mlDrops = json;
}

export class OverlayHost {
  readonly host: HTMLDivElement;
  readonly shadow: ShadowRoot;
  private root: HTMLDivElement;
  private debugCanvas?: HTMLCanvasElement;
  private labels = new Map<number, HTMLSpanElement>();
  private layers = new Map<string, LayerSet>();
  private renderPasses = new Map<string, number>();
  private buttonUpdaters = new Set<() => boolean>();
  private syncHandler = () => this.syncLayers();
  private pagehideHandler = () => this.clearAllPages();

  constructor(doc: Document = document) {
    this.host = doc.createElement("div");
    this.host.id = "manga-lens-host";
    this.host.setAttribute("data-manga-lens", "true");
    this.shadow = this.host.attachShadow({ mode: "open" });
    this.root = doc.createElement("div");
    this.root.className = "root";
    // Keep button rules inside the shadow boundary, away from host page controls.
    const style = doc.createElement("style");
    style.textContent = `
      .translate-button {
        box-sizing: border-box; border: 2px solid #121212; border-radius: 6px 0 6px 0;
        box-shadow: 2px 2px #121212; background: white; color: #121212;
        cursor: pointer; padding: 4px 7px; font: 700 14px/1.2 system-ui, sans-serif; white-space: nowrap;
      }
      .translate-button:hover, .translate-button:focus-visible { background: #121212; color: white; box-shadow: 2px 2px #ed002b; }
      .translate-button:active { background: #dc0027; color: white; box-shadow: none; }
      .translate-button:focus-visible { outline: 2px solid #dc0027; outline-offset: 2px; }
      .translate-button[aria-busy=true] { cursor: progress; }
      .translate-button:disabled { background: white; color: #4a4a4a; border-color: currentColor; box-shadow: none; cursor: default; }
      @media (pointer: coarse) { .translate-button { min-width: 44px !important; min-height: 44px !important; } }
    `;
    this.shadow.append(style, this.root);
    this.host.style.cssText = "all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;pointer-events:none!important;";
    window.addEventListener("scroll", this.syncHandler, { passive: true, capture: true });
    window.addEventListener("resize", this.syncHandler, { passive: true });
    window.visualViewport?.addEventListener("resize", this.syncHandler, { passive: true });
    window.addEventListener("pagehide", this.pagehideHandler, { once: true });
  }

  mount(): void { if (!this.host.isConnected) (document.documentElement ?? document.body).append(this.host); }

  // The selection card is a sibling of the image layer in the shared shadow root.
  setImageLayerVisible(visible: boolean): void { this.root.hidden = !visible; }

  drawDebug(image: HTMLImageElement, geometry: ImageGeometry, blocks: TextBlock[]): void {
    this.mount();
    this.debugCanvas?.remove();
    for (const label of this.labels.values()) label.remove();
    this.labels.clear();
    const canvas = document.createElement("canvas");
    canvas.className = "debug-canvas";
    canvas.width = Math.max(1, Math.round(innerWidth * devicePixelRatio));
    canvas.height = Math.max(1, Math.round(innerHeight * devicePixelRatio));
    canvas.style.cssText = "position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;";
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.scale(devicePixelRatio, devicePixelRatio);
    blocks.forEach((block) => {
      const r = { x: geometry.renderedRect.x + block.rect.x * geometry.renderedRect.w / geometry.natural.width, y: geometry.renderedRect.y + block.rect.y * geometry.renderedRect.h / geometry.natural.height, w: block.rect.w * geometry.renderedRect.w / geometry.natural.width, h: block.rect.h * geometry.renderedRect.h / geometry.natural.height };
      ctx.strokeStyle = block.inverted ? "rgb(0,90,255)" : "rgb(255,0,0)";
      ctx.lineWidth = 2;
      ctx.strokeRect(r.x, r.y, r.w, r.h);
      const label = document.createElement("span");
      label.textContent = String(block.id);
      label.className = "debug-label";
      label.style.cssText = `position:fixed;left:${Math.max(0, r.x)}px;top:${Math.max(0, r.y - 18)}px;background:#fff;color:#0046a8;font:12px/16px sans-serif;padding:0 3px;pointer-events:none;`;
      this.root.append(label); this.labels.set(block.id, label);
    });
    this.root.append(canvas); this.debugCanvas = canvas;
  }

  clearDebug(): void { this.debugCanvas?.remove(); this.debugCanvas = undefined; for (const label of this.labels.values()) label.remove(); this.labels.clear(); }

  async renderTranslation(pageId: string, image: HTMLImageElement, geometry: ImageGeometry, source: ImageDataLike,
    blocks: TextBlock[], entries: TranslationEntry[], providerSkipped: number[] = [], artRects: readonly Rect[] = [],
    terms: readonly string[] = [], creditRects: readonly Rect[] = []): Promise<RenderPageResult> {
    const started = performance.now();
    const renderPass = nextRenderPass(this.renderPasses.get(pageId));
    this.renderPasses.set(pageId, renderPass);
    setPromoteDiagnostics({ called: false, entries: entries.map((entry) => entry.blockId), entryBlockIds: entries.map((entry) => entry.blockId), entryCount: entries.length, groups: 0, groupCount: 0, phase: "render-start" });
    const gated = gatePlaceholderEntries(entries);
    const drops: Record<string, number[]> = {
      placeholder: gated.skipped.map((entry) => entry.blockId), missingBlock: [], dedupeSkipped: [],
      trimSkipped: [], creditLine: [], smallLabel: []
    };
    const passState = createRenderPassState();
    const { renderedById, placedTextRects, placedPlateRects, skippedBlocks } = passState;
    for (const entry of gated.skipped) renderedById.set(entry.id, entry);
    skippedBlocks.push(...gated.skippedBlocks);
    function skip(entry: TranslationEntry, warning: string, reason = warning): void {
      renderedById.set(entry.id, { ...entry, status: "skipped", warning });
      skippedBlocks.push({ blockId: entry.blockId, reason });
    }
    function accountForDrops(groups: TranslationGroup[], stage: string): void {
      const grouped = new Set(groups.flatMap((group) => group.entries.map((entry) => entry.id)));
      for (const entry of entries) {
        if (renderedById.has(entry.id)) continue;
        if (grouped.has(entry.id)) {
          skip(entry, "group-not-rendered");
          continue;
        }
        if (!entry.translatedText.trim()) continue;
        (drops[stage] ??= []).push(entry.blockId);
        skip(entry, `dropped-before-render:${stage}`);
      }
      publishDrops(drops);
    }
    const gatedBlockIds = new Set(gated.skippedBlocks.map((item) => item.blockId));
    this.clearPage(pageId);
    this.mount();
    const natural = { width: source.width, height: source.height };
    const wrapper = document.createElement("div");
    wrapper.className = "translation-layer";
    wrapper.style.cssText = "position:fixed;pointer-events:none;";
    const canvas = this.createPositionedCanvas(natural.width, natural.height, "manga-layer", geometry);
    const context = canvas.getContext("2d", { willReadFrequently: true });
    const counts = { maskPlates: 0, rectPlates: 0 };
    if (!context) {
      accountForDrops([], "canvasContext");
      return { ...counts, entries: entries.map((entry) => renderedById.get(entry.id) ?? entry), renderPass, renderMs: performance.now() - started, parentPlates: 0, forcedPlates: 0, finalFallbacks: 0, orphanGroups: 0, skippedBlocks, stageTimings: { postDetect: 0, grouping: 0, erase: 0, typeset: 0, draw: 0, eraseStages: emptyEraseStages() }, groups: [] };
    }
    context.clearRect(0, 0, natural.width, natural.height);
    const erasePixels = new Uint8ClampedArray(natural.width * natural.height * 4);
    const forcedPlates: Plate[] = [];
    const drawCommands: DrawCommand[] = [];
    function queueText(command: DrawCommand): void {
      drawCommands.push(command);
      const visible = intersectRect(command.typeset.textRect, command.layoutRect);
      placedTextRects.push(clampRectToPage(visible, natural.width, natural.height));
    }
    const maskStarted = performance.now();
    const pageInkMask = buildPageInkMask(source);
    const stageTimings: RenderStageTimings = { postDetect: 0, grouping: 0, erase: 0, typeset: 0, draw: 0, eraseStages: { maskBuild: performance.now() - maskStarted, perGroupErase: 0, halo: 0, residual: 0 } };
    const debugGroups: RenderGroupDebug[] = [];
    const postDetectStarted = performance.now();
    // Only provider transcriptions authorize erasure, including erase-only neighbours.
    const creditIds = new Set(blocks.filter(isCreditLine).map(block => block.id));
    for (const entry of gated.renderable) if (isCreditLine(entry)) creditIds.add(entry.blockId);
    const sourced = gated.renderable.filter(entry => !creditIds.has(entry.blockId) && entry.sourceText?.trim());
    const sourcedIds = new Set(sourced.map(entry => entry.blockId));
    const credits = [...creditRects, ...blocks.filter(block => creditIds.has(block.id)).map(block => block.rect)];
    const automaticRects = artRects.filter(rect => !creditRects.includes(rect));
    const protectedRects: Rect[] = [...creditRects];
    const renderBlocks = blocks.filter(block => sourcedIds.has(block.id)).map((block) => ({ ...block, eraseRect: getEraseRect(source, block, pageInkMask) }));
    const providerSkippedSet = new Set(providerSkipped);
    const blockById = new Map(renderBlocks.map((block) => [block.id, block]));
    const candidates = sourced.filter((entry) => blockById.has(entry.blockId));
    const entryIds = new Set(gated.renderable.map((entry) => entry.blockId));
    const duplicateIds = renderDuplicateIds(candidates, blockById);
    const renderInputEntries = candidates.filter(entry => {
      if (!duplicateIds.has(entry.id)) return true;
      drops.dedupeSkipped.push(entry.blockId);
      skip(entry, "duplicate-render");
      return false;
    });
    for (const block of blocks) {
      if (!entryIds.has(block.id) && !gatedBlockIds.has(block.id)) skippedBlocks.push({ blockId: block.id, reason: providerSkippedSet.has(block.id) ? "provider-skipped" : "no-entry" });
    }
    for (const entry of gated.renderable) if (creditIds.has(entry.blockId)) {
      drops.creditLine.push(entry.blockId);
      skip(entry, "credit-line");
    } else if (!entry.sourceText?.trim()) {
      skip(entry, "no-text");
    } else if (!blockById.has(entry.blockId)) {
      drops.missingBlock.push(entry.blockId);
      skip(entry, "Block not found", "block-not-found");
    }

    const deduped = dedupeTranslationEntries(blocks, renderInputEntries.filter((entry) => !isSkippedDuplicate(entry)));
    const survivors = new Set(deduped.entries.map((entry) => entry.id));
    const reasons = new Map(deduped.skipped.map((item) => [item.entryId, item.reason]));
    for (const entry of renderInputEntries) {
      if (survivors.has(entry.id)) continue;
      drops.dedupeSkipped.push(entry.blockId);
      skip(entry, isSkippedDuplicate(entry) ? entry.warning! : reasons.get(entry.id) ?? "dropped-before-render:dedupeSkipped");
    }
    // Leave containment trimming to grouping so it can recover missing renderable blocks.
    const renderableEntries: TranslationEntry[] = [];
    for (const entry of deduped.entries) {
      const block = blockById.get(entry.blockId);
      if (block && isLikelySmallLabel(block, entry)) {
        drops.smallLabel.push(entry.blockId);
        skip(entry, "small-label");
      } else {
        renderableEntries.push(entry);
      }
    }

    // Include recoverable inputs, since a small label or a duplicate can
    // still become the only usable translation during the fallback pass.
    const styleForBlock = pageLettering(renderInputEntries);
    stageTimings.postDetect = performance.now() - postDetectStarted;

    const groupingStarted = performance.now();
    const preGroupSkipped: TranslationEntry[] = [];
    // Whole-page boxes are already complete bubbles. Do not merge them into detector neighbours.
    const isVision = (entry: TranslationEntry) => blockById.get(entry.blockId)?.source === "vision";
    const groups = groupTranslationEntries(renderBlocks.filter(block => block.source !== "vision"), renderableEntries.filter(entry => !isVision(entry)), drops.dedupeSkipped, (entry) => preGroupSkipped.push(entry))
      .sort((left, right) => rectArea(right.layoutRect) - rectArea(left.layoutRect) || left.id - right.id);
    const recovered = new Set(groups.filter((group) => group.orphan).flatMap((group) => group.entries));
    for (const entry of preGroupSkipped) {
      drops.trimSkipped.push(entry.blockId);
      if (!recovered.has(entry)) skip(entry, "duplicate-region");
    }
    setPromoteDiagnostics({ ...readPromoteDiagnostics(), groups: groups.length, groupCount: groups.length, phase: "before-promote" });
    promoteContainedTranslations(groups, renderInputEntries.filter(entry => !isVision(entry)), blockById, renderedById, skippedBlocks);
    appendOrphanGroups(groups, renderBlocks, renderableEntries.filter(isVision), new Set());
    stageTimings.grouping = performance.now() - groupingStarted;
    const renderedRects: Rect[] = [];
    const visionPlates: { plate: Rect; textArea: Rect; outline: Set<number> }[] = [];
    // Reserve blank space only when both neighbours can expand without
    // intersecting. Make the decision independent of the order of painting.
    const enclosed = new Map<number, Rect>();
    const expandedLayouts = new Map(renderBlocks.map(block => {
      // Only extend a transcribed detector crop on white paper. Manual and
      // whole-page boxes have their own boundaries and must retain them.
      const rect = block.source !== "vision" && !block.manual && !block.inverted
        ? enclosedDialogueRect(source, block.rect) : undefined;
      if (rect && !renderBlocks.some(other => other !== block && !overlapArea(block.rect, other.rect) &&
          overlapArea(rect, other.rect) > 0)) enclosed.set(block.id, rect);
      return [block.id, dialogueLayoutRect(source, enclosed.get(block.id) ?? block.rect)];
    }));
    const dialogueBounds = (block: TextBlock): Rect => {
      const expanded = expandedLayouts.get(block.id) ?? block.rect;
      const conflicts = renderBlocks.some(other => other.id !== block.id &&
        !overlapArea(block.rect, other.rect) && overlapArea(expanded, expandedLayouts.get(other.id)!) > 0);
      return conflicts ? block.rect : expanded;
    };
    // An unreadable fallback must leave the source visible, even after an erase pass.
    const rejectOverflow = (block: TextBlock, entry: TranslationEntry) => {
      protectedRects.push(block.rect);
      skip(entry, "text-overflow");
    };
    const queueVision = (block: TextBlock, entry: TranslationEntry) => {
      const start = performance.now();
      const style = styleForBlock(block, entry);
      style.orientation = "h";
      const plate = clampRectToPage(expandRect(block.rect, 3), natural.width, natural.height);
      const outline = dialogueOutline(source, plate);
      const fit = (bounds: Rect) => fitVisionText(entry.translatedText, bounds,
        (text, size) => measureLettering(context, text, size, style), natural.width, terms);
      let layoutRect = avoidCredits(dialogueBounds(block), credits);
      let typeset = fit(layoutRect);
      const overlap = outlineOverlap(outline, natural.width, typeset.textRect);
      if (overlap && !typeset.overflow) {
        // Curved borders may enter a rectangular vision box at its corners.
        // Keep a narrower layout only when it actually improves clearance.
        const gap = Math.ceil(layoutRect.w * 0.06);
        const inset = { ...layoutRect, x: layoutRect.x + gap, w: layoutRect.w - 2 * gap };
        const alternative = fit(inset);
        if (!alternative.overflow && alternative.fontSize >= typeset.fontSize * 0.8 &&
            outlineOverlap(outline, natural.width, alternative.textRect) < overlap) {
          layoutRect = inset;
          typeset = alternative;
        }
      }
      if (typeset.overflow) {
        stageTimings.typeset += performance.now() - start;
        rejectOverflow(block, entry);
        return;
      }
      style.fontSize = typeset.fontSize;
      style.lineCount = typeset.lines.length;
      visionPlates.push({ plate, textArea: block.rect, outline });
      placedPlateRects.push(plate);
      queueText({ layoutRect, typeset, style });
      renderedRects.push(block.rect);
      renderedById.set(entry.id, { ...entry, style, lines: typeset.lines, textRect: typeset.textRect,
        overflow: typeset.overflow, status: "translated", warning: "page-vision" });
      stageTimings.typeset += performance.now() - start;
      return typeset.textRect;
    };
    // Wait for actual placements: a dedupe survivor may fail erase or layout.
    function* renderQueue(): Generator<TranslationGroup> {
      yield* groups;
      const candidates: TranslationGroup[] = [];
      appendOrphanGroups(candidates, renderBlocks, [...renderedById.values()].filter(isSkippedDuplicate), new Set());
      for (const candidate of candidates) {
        const { rect } = candidate.blocks[0];
        const threshold = rectArea(rect) * 0.5;
        if (!threshold || renderedRects.some((other) => overlapArea(rect, other) >= threshold)) continue;
        const entry = candidate.entries[0];
        const index = skippedBlocks.findIndex((skip) => skip.blockId === entry.blockId && skip.reason === entry.warning);
        if (index >= 0) skippedBlocks.splice(index, 1);
        candidate.id = groups.length;
        groups.push(candidate);
        yield candidate;
      }
    }
    for (const originalGroup of renderQueue()) {
      let group = originalGroup;
      let firstEntry = group.entries[0];
      const duplicateFallback = group.orphan && isSkippedDuplicate(firstEntry);
      let firstBlock = blockById.get(firstEntry.blockId) ?? group.blocks[0];
      if (!firstEntry || !firstBlock) continue;
      if (firstBlock.source === "vision" && firstBlock.forcePlate) {
        const textRect = queueVision(firstBlock, firstEntry);
        if (!textRect) continue;
        debugGroups.push({ blockIds: [firstBlock.id], anchorRect: firstBlock.rect,
          entries: [{ entryId: firstEntry.id, blockId: firstBlock.id, textRect }] });
        continue;
      }
      let style = styleForBlock(firstBlock, firstEntry);
      style.orientation = resolveBlockOrientation(firstBlock.rect, style.orientation);
      if (style.orientation === "v" && group.layoutRect.h <= group.layoutRect.w * 2) style.orientation = "h";
      const eraseStarted = performance.now();
      let erased = eraseBlocks(source, group.eraseBlocks, { pageInkMask }, group.eraseRect);
      stageTimings.erase += performance.now() - eraseStarted;
      if (stageTimings.eraseStages && erased.eraseStages) {
        stageTimings.eraseStages.perGroupErase += erased.eraseStages.perGroupErase;
        stageTimings.eraseStages.halo += erased.eraseStages.halo;
        stageTimings.eraseStages.residual += erased.eraseStages.residual;
      }
      for (const skipped of erased.skippedBlocks) skippedBlocks.push(skipped);
      let recheck = postEraseRecheck(source, erased, firstBlock, expandRect(group.anchorRect, 2), { pageInkMask });
      let residualPlatePending = recheck.skipped;
      const vision = firstBlock.source === "vision";
      let forcePlate = (vision || !!duplicateFallback) && (recheck.skipped || !canDrawAfterErase(recheck.result));
      if (recheck.skipped && !forcePlate) {
        const groupBlockIds = new Set(group.blocks.map((block) => block.id));
        const fallback = chooseEraseResidualFallback(group.entries, renderInputEntries.filter((entry) => groupBlockIds.has(entry.blockId)), new Set(group.entries.map((entry) => entry.id)));
        const fallbackBlock = fallback ? blockById.get(fallback.blockId) : undefined;
        if (fallbackBlock && overlapArea(firstBlock.rect, fallbackBlock.rect) < 0.6 * rectArea(firstBlock.rect)) {
          forcePlate = true;
        } else if (fallback && fallbackBlock) {
          const retryErased = eraseBlocks(source, [fallbackBlock], { pageInkMask }, expandRect(fallbackBlock.rect, 2));
          const retryRecheck = postEraseRecheck(source, retryErased, fallbackBlock, expandRect(fallbackBlock.rect, 2), { pageInkMask });
          if (!retryRecheck.skipped && canDrawAfterErase(retryRecheck.result)) {
            for (const entry of group.entries) skip(entry, "superseded-by-erase-fallback");
            group = { ...group, entries: [fallback], text: fallback.translatedText, preferredLines: fallback.lines?.filter(Boolean) ?? [], sharedLayout: true, blocks: [fallbackBlock], anchorRect: fallbackBlock.rect, eraseBlocks: [fallbackBlock], eraseRect: expandRect(fallbackBlock.rect, 2) };
            firstEntry = fallback;
            firstBlock = fallbackBlock;
            style = styleForBlock(firstBlock, firstEntry);
            style.orientation = resolveBlockOrientation(firstBlock.rect, style.orientation);
            erased = retryErased;
            recheck = retryRecheck;
            residualPlatePending = recheck.skipped;
          }
        }
      }
      const erasedFinal = recheck.result;
      if (!forcePlate && !canDrawAfterErase(erasedFinal) && !residualPlatePending) {
        for (const entry of group.entries) renderedById.set(entry.id, { ...entry, style, status: "skipped", warning: erasedFinal.skippedBlocks.map((item) => item.reason).join(",") || "erase-empty", postEraseResidual: recheck.postEraseResidual, postEraseResidualPixels: recheck.postEraseResidualPixels, residualPct: erasedFinal.residualPct, outsideChangedPx: erasedFinal.outsideChangedPx });
        debugGroups.push({ blockIds: group.blocks.map((block) => block.id), anchorRect: { ...group.anchorRect }, entries: group.entries.map((entry) => ({ entryId: entry.id, blockId: entry.blockId, textRect: { ...entry.textRect } })) });
        continue;
      }
      const sameBlockEntries = group.entries.every((entry) => entry.blockId === firstEntry.blockId);
      const segments = group.sharedLayout && sameBlockEntries ? [{ entries: group.entries, text: group.text, layoutRect: expandRect(group.anchorRect, 2), style, preferredLines: group.entries.length === 1 ? group.preferredLines : undefined, block: firstBlock }] : group.entries.map((entry) => {
        const block = blockById.get(entry.blockId) ?? firstBlock;
        const entryStyle = styleForBlock(block, entry);
        entryStyle.orientation = resolveBlockOrientation(block.rect, entryStyle.orientation);
        return { entries: [entry], text: entry.translatedText, layoutRect: expandRect(block.rect, 2), style: entryStyle, preferredLines: entry.lines?.filter(Boolean), block };
      });
      // Erase-only neighbours have no text segment and still need their original mask.
      const bubbles = new Map(segments.map(({ block }) => [block.id, enclosed.get(block.id) ?? whiteBubbleRect(source, block.rect) ??
        (residualPlatePending ? whiteBubbleRect(source, expandRect(block.rect, 3), true) : undefined)]));
      if (!forcePlate && group.eraseBlocks.some(block => !bubbles.get(block.id))) copyEraseLayer(erasePixels, erasedFinal);
      const debugEntries: RenderGroupDebug["entries"] = [];
      type Segment = (typeof segments)[number];
      type PreparedSegment = TextRectPlacementCandidate & { segment: Segment; typeset: TypesetResult; style: EntryStyle; warning?: string; fontRange: { minFontSize: number; maxFontSize: number } };
      const prepared: PreparedSegment[] = [];
      for (const [segmentIndex, segment] of segments.entries()) {
        const dialogue = bubbles.get(segment.block.id) || whiteBubbleRect(source, expandRect(segment.block.rect, 4), true);
        if (dialogue) {
          segment.layoutRect = dialogueBounds(segment.block);
        } else if (vision) {
          segment.layoutRect = segment.block.rect;
        } else if (segment.layoutRect.w < 40 && Array.from(segment.text).length >= 4) {
          const targetWidth = Math.min(120, Math.max(60, segment.layoutRect.w * 1.6));
          const extra = targetWidth - segment.layoutRect.w;
          segment.layoutRect = { x: Math.max(0, segment.layoutRect.x - extra / 2), y: segment.layoutRect.y, w: targetWidth, h: segment.layoutRect.h };
        }
        const initialBounds = segment.layoutRect;
        segment.layoutRect = avoidCredits(initialBounds, credits);
        segment.style.orientation = resolveBlockOrientation(segment.block.rect, segment.style.orientation);
        if (shouldPreferHorizontalNarrow(segment.text, segment.block.rect, segment.style.orientation)) segment.style.orientation = "h";
        const fontRange = readableFontRange(segment.layoutRect, segment.text, segment.entries[0].sourceText, natural.width);
        const typesetStarted = performance.now();
        let typeset = this.typeset(context, segment.text, segment.layoutRect, segment.style, segment.preferredLines, fontRange, terms);
        stageTimings.typeset += performance.now() - typesetStarted;
        const anchor = ensureTextRectInBlock(typeset.textRect, segment.block.rect);
        const warning = anchor.warning;
        if (warning) {
          const dx = anchor.textRect.x - typeset.textRect.x;
          const dy = anchor.textRect.y - typeset.textRect.y;
          typeset = { ...typeset, textRect: anchor.textRect, glyphs: typeset.glyphs.map((glyph) => ({ ...glyph, x: glyph.x + dx, y: glyph.y + dy })) };
        }
        const glyphLayout = segment.style.orientation === "v" ? validateGlyphLayout(typeset, segment.layoutRect) : { ok: true };
        if (!glyphLayout.ok) {
          const resolvedStyle: EntryStyle = { ...segment.style, fontSize: typeset.fontSize };
          for (const entry of segment.entries) renderedById.set(entry.id, { ...entry, style: resolvedStyle, status: "skipped", warning: "typeset-overlap" });
          skippedBlocks.push({ blockId: segment.block.id, reason: "typeset-overlap" });
          continue;
        }
        if (typeset.overflow) {
          const resolvedStyle: EntryStyle = { ...segment.style, fontSize: typeset.fontSize };
          const overflowWarning = typeset.warning ?? "text-overflow";
          for (const entry of segment.entries) renderedById.set(entry.id, { ...entry, style: resolvedStyle, status: "skipped", warning: overflowWarning });
          skippedBlocks.push({ blockId: segment.block.id, reason: overflowWarning });
        } else {
          prepared.push({ id: segment.entries[0].id * 1000 + segmentIndex, blockRect: dialogue || initialBounds !== segment.layoutRect ? segment.layoutRect : segment.block.rect,
            textRect: typeset.textRect, fontSize: typeset.fontSize, segment, typeset, style: segment.style, warning, fontRange });
        }
      }
      const placements = placeTextRectsLargestFirst(prepared, (candidate, fontSize) => {
        const typesetStarted = performance.now();
        const typeset = this.typeset(context, candidate.segment.text, candidate.segment.layoutRect, candidate.segment.style,
          candidate.segment.preferredLines, { minFontSize: Math.min(candidate.fontRange.minFontSize, fontSize),
            maxFontSize: Math.min(candidate.fontRange.maxFontSize, fontSize) }, terms);
        stageTimings.typeset += performance.now() - typesetStarted;
        const anchor = ensureTextRectInBlock(typeset.textRect, candidate.segment.block.rect);
        const dx = anchor.textRect.x - typeset.textRect.x;
        const dy = anchor.textRect.y - typeset.textRect.y;
        const anchored = anchor.warning ? { ...typeset, textRect: anchor.textRect, glyphs: typeset.glyphs.map((glyph) => ({ ...glyph, x: glyph.x + dx, y: glyph.y + dy })) } : typeset;
        return { ...candidate, textRect: anchored.textRect, fontSize: anchored.fontSize, typeset: anchored, warning: anchor.warning ?? candidate.warning };
      }, [...placedTextRects, ...placedPlateRects]);
      for (const placement of placements) {
        const segment = placement.segment;
        if (placement.skipped) {
          for (const entry of segment.entries) renderedById.set(entry.id, { ...entry, style: { ...segment.style, fontSize: placement.fontSize }, status: "skipped", warning: "layout-collision" });
          skippedBlocks.push({ blockId: segment.block.id, reason: "layout-collision" });
          continue;
        }
        const dx = placement.textRect.x - placement.typeset.textRect.x;
        const dy = placement.textRect.y - placement.typeset.textRect.y;
        const typeset = dx || dy ? { ...placement.typeset, textRect: placement.textRect, glyphs: placement.typeset.glyphs.map((glyph) => ({ ...glyph, x: glyph.x + dx, y: glyph.y + dy })) } : placement.typeset;
        const bubble = bubbles.get(segment.block.id);
        // A residual retry can contain only the anchor. Retain the other bubbles' own samples.
        const paper = erasedFinal.fillsByBlock?.get(segment.block.id) ?? erased.fillsByBlock?.get(segment.block.id)
          ?? fallbackFill(segment.block.inverted);
        const plateFill = !bubble && (vision || residualPlatePending) && !forcePlate ? safePlateFill(source, segment.block, paper) : undefined;
        setLetteringContrast(segment.style, plateFill ?? (bubble || forcePlate ? fallbackFill(segment.block.inverted) : paper));
        if (segment.style.orientation === "h") segment.style.lineCount = typeset.lines.length;
        const resolvedStyle: EntryStyle = { ...segment.style, fontSize: typeset.fontSize };
        if (segment.style.orientation === "v" && !validateGlyphLayout(typeset, segment.layoutRect).ok) {
          for (const entry of segment.entries) renderedById.set(entry.id, { ...entry, style: resolvedStyle, status: "skipped", warning: "typeset-overlap" });
          skippedBlocks.push({ blockId: segment.block.id, reason: "typeset-overlap" });
          continue;
        }
        const plate = bubble || plateFill || forcePlate ? planPlate(source, segment.block, typeset.textRect, bubble) : undefined;
        const fallbackRect = plate?.rect;
        if (plateFill && fallbackRect && placedPlateRects.some((other) => overlapArea(other, fallbackRect) > 0)) {
          for (const entry of segment.entries) renderedById.set(entry.id, { ...entry, style: resolvedStyle, status: "skipped", warning: "layout-collision" });
          skippedBlocks.push({ blockId: segment.block.id, reason: "layout-collision" });
          continue;
        }
        const painted = plate && !forcePlate && paintPlate(erasePixels, source, counts, plate, plateFill, erasedFinal.mask);
        const residualPlate = residualPlatePending && painted;
        if (plate && forcePlate) forcedPlates.push(plate);
        if (fallbackRect) placedPlateRects.push(fallbackRect);
        queueText({ layoutRect: segment.layoutRect, typeset, style: segment.style });
        // Erase-only neighbours can inflate group.rect beyond the rendered blocks.
        renderedRects.push(typeset.textRect, segment.block.rect);
        for (const entry of segment.entries) {
          const warning = vision ? "page-vision" : duplicateFallback ? "duplicate-fallback" : forcePlate ? "erase-plate-forced" : residualPlate ? "erase-residual-plate" : placement.warning ?? entry.warning;
          renderedById.set(entry.id, { ...entry, lines: typeset.lines, textRect: typeset.textRect, style: resolvedStyle, overflow: typeset.overflow, postEraseResidual: recheck.postEraseResidual, postEraseResidualPixels: recheck.postEraseResidualPixels, residualPct: erasedFinal.residualPct, outsideChangedPx: erasedFinal.outsideChangedPx, status: "translated", warning });
          debugEntries.push({ entryId: entry.id, blockId: entry.blockId, textRect: { ...typeset.textRect } });
        }
      }
      if (group.blocks.every((block) => debugEntries.some((entry) => entry.blockId === block.id))) renderedRects.push(group.rect);
      debugGroups.push({ blockIds: group.blocks.map((block) => block.id), anchorRect: { ...group.anchorRect }, entries: debugEntries });
    }
    const orphanGroups = groups.filter((group) => group.orphan).length;
    if (typeof document !== "undefined" && document.documentElement?.dataset) {
      document.documentElement.dataset.mlGroup = JSON.stringify({
        renderable: renderableEntries.map((entry) => entry.blockId),
        grouped: groups.flatMap((group) => group.entries.map((entry) => entry.blockId)),
        orphans: groups.filter((group) => group.orphan).map((group) => group.entries.map((entry) => entry.blockId)),
        groupBlocks: groups.slice(0, 20).map((group) => group.blocks.map((block) => block.id)),
        blocksCount: renderBlocks.length
      }).slice(0, 4000);
    }
    accountForDrops(groups, "grouping");
    passState.parentPlates = applyParentPlates(erasePixels, source, renderBlocks, renderedById, counts);
    // Group and erase bounds can span untouched narration. Only queued text counts.
    const fallbackBlockIds = new Set<number>();
    for (const entry of renderInputEntries) {
      const previous = renderedById.get(entry.id);
      if ((previous && previous.status !== "skipped") || !entry.translatedText.trim()) continue;
      const block = blockById.get(entry.blockId);
      if (!block || fallbackBlockIds.has(block.id)) continue;
      const threshold = rectArea(block.rect) * 0.15;
      if (!threshold || placedTextRects.some((rect) => overlapArea(block.rect, rect) >= threshold)) continue;

      const index = skippedBlocks.findIndex((skip) => skip.blockId === entry.blockId && skip.reason === previous?.warning);
      if (index >= 0) skippedBlocks.splice(index, 1);
      if (block.source === "vision" && block.forcePlate) {
        if (queueVision(block, entry)) fallbackBlockIds.add(block.id);
        continue;
      }
      const layoutRect = avoidCredits(block.source === "vision" ? block.rect : expandRect(block.rect, 2), credits);
      const typesetStarted = performance.now();
      const style = styleForBlock(block, entry);
      style.orientation = resolveBlockOrientation(block.rect, style.orientation);
      setLetteringContrast(style, fallbackFill(block.inverted));
      const range = readableFontRange(layoutRect, entry.translatedText, entry.sourceText, natural.width);
      let typeset = this.typeset(context, entry.translatedText, layoutRect, style, entry.lines, range, terms);
      if (typeset.overflow) {
        style.orientation = "h";
        const floor = Math.max(7, Math.round(natural.width * 0.007));
        typeset = this.typeset(context, entry.translatedText, layoutRect, style, undefined,
          { ...range, minFontSize: Math.min(range.minFontSize, floor) }, terms);
      }
      stageTimings.typeset += performance.now() - typesetStarted;
      if (typeset.overflow) {
        rejectOverflow(block, entry);
        continue;
      }
      if (style.orientation === "h") style.lineCount = typeset.lines.length;
      fallbackBlockIds.add(block.id);
      forcedPlates.push(planPlate(source, block, typeset.textRect, enclosed.get(block.id) ?? whiteBubbleRect(source, block.rect)));
      queueText({ layoutRect, typeset, style });
      renderedById.set(entry.id, {
        ...entry, lines: typeset.lines, textRect: typeset.textRect, style: { ...style, fontSize: typeset.fontSize },
        overflow: typeset.overflow, status: "translated", warning: block.source === "vision" ? "page-vision" : "final-fallback"
      });
    }
    const finalFallbacks = fallbackBlockIds.size;
    const plateStarted = performance.now();
    let paintedForced = 0;
    for (const plate of forcedPlates) {
      if (paintPlate(erasePixels, source, counts, plate)) paintedForced++;
    }
    // Only successfully placed sentences can cover an untranslated fragment.
    const drawnIds = new Set([...renderedById.values()].filter(e => e.status === "translated").map(e => e.blockId));
    const parents = renderBlocks.filter(block => drawnIds.has(block.id));
    for (const block of blocks) {
      if (sourcedIds.has(block.id)) continue;
      if (entryIds.has(block.id) || creditIds.has(block.id) || gatedBlockIds.has(block.id) || block.manual) {
        protectedRects.push(block.rect);
      } else if (!coverSentenceFragment(erasePixels, source, block.rect, parents, counts)) {
        automaticRects.push(block.rect);
      }
    }
    for (const { plate, outline } of visionPlates) {
      fillWhitePlate(erasePixels, natural.width, plate);
      for (const pixel of outline) erasePixels[pixel * 4 + 3] = 0;
      counts.rectPlates++;
      paintedForced++;
    }
    const confirmed = visionPlates.map(({ textArea }) => textArea);
    for (const rect of automaticRects) restoreSource(erasePixels, source, rect, confirmed);
    // Explicit exclusions, failed translations and manual regions always win.
    for (const rect of protectedRects) restoreSource(erasePixels, source, rect);
    stageTimings.erase += performance.now() - plateStarted;
    context.putImageData(toImageData({ data: erasePixels, width: natural.width, height: natural.height }), 0, 0);
    const drawStarted = performance.now();
    for (const command of drawCommands) {
      context.save();
      context.beginPath();
      context.rect(command.layoutRect.x, command.layoutRect.y, command.layoutRect.w, command.layoutRect.h);
      context.clip();
      this.drawText(context, command.typeset, command.style);
      context.restore();
    }
    stageTimings.draw += performance.now() - drawStarted;
    wrapper.append(canvas);
    this.clearPage(pageId);
    replacePageLayer(this.root, pageId, wrapper);
    const layer: LayerSet = { wrapper, canvas, visible: true, image };
    this.layers.set(pageId, layer);
    this.observeImage(layer);
    await this.positionAfterRender(layer);
    return { ...counts, entries: entries.map((entry) => renderedById.get(entry.id) ?? { ...entry, status: "skipped", warning: "No render group" }), renderPass, renderMs: performance.now() - started, parentPlates: passState.parentPlates, forcedPlates: paintedForced, finalFallbacks, orphanGroups, skippedBlocks, stageTimings, groups: debugGroups };
  }
  setTranslationVisible(pageId: string, visible: boolean): void {
    const layer = this.layers.get(pageId);
    if (!layer) return;
    layer.visible = visible;
    layer.canvas.hidden = !visible;
  }

  clearPage(pageId: string): void {
    const layer = this.layers.get(pageId);
    if (layer) {
      this.cancelPositionRetry(layer);
      layer.resizeObserver?.disconnect();
      if (layer.loadHandler) layer.image.removeEventListener("load", layer.loadHandler);
    }
    layer?.wrapper.remove();
    this.layers.delete(pageId);
  }

  clearAllPages(): void { for (const pageId of this.layers.keys()) this.clearPage(pageId); this.renderPasses.clear(); }

  /** Anchor by the right edge so a wider label never spills off the reader. */
  updateButton(button: HTMLButtonElement, entry: ImageEntry): void {
    const rect = entry.element.getBoundingClientRect();
    const width = document.documentElement.clientWidth || window.innerWidth;
    const busy = entry.phase === "detecting" || entry.phase === "translating" || entry.phase === "rendering";
    // Ready also covers a page with no drawable text. Use the final coverage
    // count, since provisional entries and skipped crops cannot be toggled.
    const empty = entry.phase === "ready" && entry.renderedTranslations === 0;
    const [label, action] = empty ? ["无译文", "没有可显示的译文，已保留原图"] :
      busy ? ["处理中", "处理中，请稍候"] :
      entry.phase === "failed" ? ["重试", "翻译失败，点击重试"] :
      entry.state.showingTranslation ? ["原文", "显示原文"] :
      ["译", entry.phase === "ready" ? "显示译文" : "翻译这张图片"];
    if (button.disabled !== empty) button.disabled = empty;
    if (button.textContent !== label) button.textContent = label;
    // Position updates run on scroll. Avoid repeating accessibility announcements.
    if (button.title !== action) {
      button.title = action;
      button.setAttribute("aria-label", action);
      button.setAttribute("aria-busy", String(busy));
    }
    button.style.right = `${Math.max(6, width - rect.right + 6)}px`;
    button.style.top = `${Math.max(0, rect.top + 6)}px`;
  }

  button(entry: ImageEntry, onClick: () => void): HTMLButtonElement {
    this.mount();
    const button = document.createElement("button");
    button.type = "button"; button.className = "translate-button"; button.textContent = "译";
    button.style.cssText = "position:fixed;min-width:30px;min-height:30px;pointer-events:auto;";
    button.addEventListener("click", onClick);
    this.root.append(button);
    const update = () => {
      if (!button.isConnected) { this.buttonUpdaters.delete(update); return false; }
      this.updateButton(button, entry);
      return true;
    };
    this.buttonUpdaters.add(update);
    update();
    return button;
  }

  private syncLayers(): void {
    for (const layer of this.layers.values()) this.positionLayer(layer);
    for (const update of [...this.buttonUpdaters]) update();
  }

  private positionLayer(layer: LayerSet): void {
    if (!layer.image.isConnected || !layer.wrapper.isConnected) return;
    let geometry: ImageGeometry;
    try { geometry = getImageGeometry(layer.image); } catch { return; }
    const styles = layerPositionStyles(geometry);
    if (!styles) {
      this.schedulePositionRetry(layer);
      return;
    }
    this.cancelPositionRetry(layer);
    const { wrapper, canvas: canvasStyle } = styles;
    layer.wrapper.style.left = `${wrapper.x}px`;
    layer.wrapper.style.top = `${wrapper.y}px`;
    layer.wrapper.style.width = `${wrapper.w}px`;
    layer.wrapper.style.height = `${wrapper.h}px`;
    layer.canvas.style.left = `${canvasStyle.left}px`;
    layer.canvas.style.top = `${canvasStyle.top}px`;
    layer.canvas.style.width = `${canvasStyle.width}px`;
    layer.canvas.style.height = `${canvasStyle.height}px`;
  }

  private observeImage(layer: LayerSet): void {
    if (typeof ResizeObserver === "function") {
      layer.resizeObserver = new ResizeObserver(() => this.positionLayer(layer));
      layer.resizeObserver.observe(layer.image);
    }
    layer.loadHandler = () => this.positionLayer(layer);
    layer.image.addEventListener("load", layer.loadHandler);
  }

  private async positionAfterRender(layer: LayerSet): Promise<void> {
    try { await layer.image.decode(); } catch { /* a failed decode is handled by the existing image state */ }
    this.positionLayer(layer);
  }

  private schedulePositionRetry(layer: LayerSet): void {
    if (layer.retryFrame !== undefined || !layer.wrapper.isConnected || !layer.image.isConnected) return;
    const now = performance.now();
    layer.retryStartedAt ??= now;
    if (now - layer.retryStartedAt >= 2_000) {
      layer.retryStartedAt = undefined;
      return;
    }
    const retry = () => {
      layer.retryFrame = undefined;
      layer.retryCancel = undefined;
      this.positionLayer(layer);
    };
    if (typeof requestAnimationFrame === "function") {
      layer.retryFrame = requestAnimationFrame(retry);
      layer.retryCancel = () => cancelAnimationFrame(layer.retryFrame!);
    } else {
      layer.retryFrame = window.setTimeout(retry, 16);
      layer.retryCancel = () => window.clearTimeout(layer.retryFrame!);
    }
  }

  private cancelPositionRetry(layer: LayerSet): void {
    layer.retryCancel?.();
    layer.retryFrame = undefined;
    layer.retryStartedAt = undefined;
    layer.retryCancel = undefined;
  }

  private createCanvas(width: number, height: number, className: string): HTMLCanvasElement {
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, width); canvas.height = Math.max(1, height); canvas.className = className;
    return canvas;
  }

  private createPositionedCanvas(width: number, height: number, className: string, geometry: ImageGeometry): HTMLCanvasElement {
    const canvas = this.createCanvas(width, height, className);
    const left = geometry.renderedRect.x - geometry.contentRect.x;
    const top = geometry.renderedRect.y - geometry.contentRect.y;
    canvas.style.cssText = `position:absolute;left:${left}px;top:${top}px;width:${geometry.renderedRect.w}px;height:${geometry.renderedRect.h}px;pointer-events:none;`;
    return canvas;
  }

  private typeset(context: CanvasRenderingContext2D, text: string, rect: Rect, style: EntryStyle,
    preferredLines: string[] | undefined, range: { minFontSize: number; maxFontSize: number }, terms: readonly string[]): TypesetResult {
    // The actual clip can be narrower than the detector after protecting credits.
    // Resolve fitText's horizontal override before measurement and keep it for drawText.
    if (shouldPreferHorizontalNarrow(text, rect, style.orientation)) style.orientation = "h";
    const measure = (value: string, fontSize: number) => measureLettering(context, value, fontSize, style);
    return fitText(text, rect, measure, { ...range, orientation: style.orientation, align: style.align,
      lineHeight: 1.18, lineCount: style.lineCount, preserveLineCount: false, preferredLines, style, terms });
  }

  private drawText(context: CanvasRenderingContext2D, typeset: TypesetResult, style: EntryStyle): void {
    context.save();
    context.font = canvasFont(typeset.fontSize, style);
    context.textBaseline = "top";
    context.lineJoin = "round";
    context.lineWidth = style.outline;
    if (style.orientation === "v") {
      for (const glyph of typeset.glyphs) this.drawGlyph(context, glyph.text, glyph.x, glyph.y, style);
      context.restore();
      return;
    }
    for (const [lineIndex, line] of typeset.lines.entries()) {
      const { endSpace } = measureLettering(context, line, typeset.fontSize, style);
      const centerX = typeset.textRect.x + typeset.textRect.w / 2;
      const x = style.align === "left" ? typeset.textRect.x :
        style.align === "right" ? typeset.textRect.x + typeset.textRect.w + endSpace : centerX + endSpace / 2;
      this.drawGlyph(context, line, x, typeset.textRect.y + lineIndex * typeset.lineHeight, style, style.align);
    }
    context.restore();
  }

  private drawGlyph(context: CanvasRenderingContext2D, text: string, x: number, y: number, style: EntryStyle, align: CanvasTextAlign = "center"): void {
    context.save();
    context.textAlign = align;

    if (style.shadow && style.shadowColor) { context.shadowColor = style.shadowColor; context.shadowBlur = style.shadow; }
    if (style.outline > 0 && style.outlineColor) { context.strokeStyle = style.outlineColor; context.strokeText(text, x, y); }
    context.fillStyle = style.color;
    context.fillText(text, x, y);
    context.restore();
  }
}

function emptyEraseStages(): EraseStageTimings { return { maskBuild: 0, perGroupErase: 0, halo: 0, residual: 0 }; }

/** A full-width Chinese stop has a large blank right bearing. Use the same
 * measured ink bounds for fitting and centering, keeping room for the outline. */
function measureLettering(context: CanvasRenderingContext2D, text: string, size: number, style: EntryStyle) {
  context.font = canvasFont(size, style);
  context.textAlign = "left";
  const { width, actualBoundingBoxRight } = context.measureText(text);
  const endSpace = style.orientation === "h" && /[。，、！？；：]$/u.test(text) && actualBoundingBoxRight > 0
    ? Math.min(size * 0.6, Math.max(0, width - actualBoundingBoxRight - Math.max(1, style.outline / 2))) : 0;
  return { width, height: size, endSpace };
}

function canvasFont(size: number, style: EntryStyle): string {
  const family = style.fontFamily === "serif"
    ? '"Manga Lens Noto Serif SC", "Noto Serif CJK SC", "SimSun", serif'
    : '"Manga Lens Noto Sans SC", "Microsoft YaHei", sans-serif';
  return `${style.weight} ${size}px ${family}`;
}

function toImageData(source: ImageDataLike): ImageData {
  return new ImageData(new Uint8ClampedArray(source.data), source.width, source.height);
}

function copyEraseLayer(target: Uint8ClampedArray, erased: GroupEraseResult): void {
  for (let index = 0; index < erased.mask.length; index++) if (erased.mask[index]) {
    const offset = index * 4;
    target[offset] = erased.imageData.data[offset];
    target[offset + 1] = erased.imageData.data[offset + 1];
    target[offset + 2] = erased.imageData.data[offset + 2];
    target[offset + 3] = erased.imageData.data[offset + 3] ?? 255;
  }
}


function effectiveTranslatedLength(text: string | undefined): number {
  return Array.from((text ?? "").replace(/[\s\p{P}\p{S}]/gu, "")).length;
}

function readPromoteDiagnostics(): Record<string, unknown> {
  const records = (globalThis as unknown as { __mlPromote?: Array<Record<string, unknown>> }).__mlPromote;
  return records?.[0] ?? {};
}

const PROMOTE_DIAGNOSTICS_MAX_LENGTH = 3000;

function serializePromoteDiagnostics(records: Array<Record<string, unknown>>): string {
  const serialized = JSON.stringify(records);
  if (serialized.length <= PROMOTE_DIAGNOSTICS_MAX_LENGTH) return serialized;
  for (let keep = records.length - 1; keep >= 1; keep--) {
    const candidate = [...records.slice(0, keep), { truncated: true, omitted: records.length - keep }];
    const candidateSerialized = JSON.stringify(candidate);
    if (candidateSerialized.length <= PROMOTE_DIAGNOSTICS_MAX_LENGTH) return candidateSerialized;
  }
  const summary = records[0] ?? {};
  return JSON.stringify([{
    called: summary.called,
    groups: summary.groups,
    groupCount: summary.groupCount,
    entryCount: summary.entryCount,
    truncated: true
  }]);
}

function publishPromoteDiagnostics(records: Array<Record<string, unknown>>): void {
  (globalThis as unknown as { __mlPromote?: Array<Record<string, unknown>> }).__mlPromote = records;
  if (typeof document !== "undefined" && document.documentElement) {
    const serialized = serializePromoteDiagnostics(records);
    if (document.documentElement.dataset) document.documentElement.dataset.mlPromote = serialized;
    else document.documentElement.setAttribute("data-ml-promote", serialized);
  }
}

function setPromoteDiagnostics(summary: Record<string, unknown>): void {
  publishPromoteDiagnostics([summary]);
}

function rectContains(outer: Rect, inner: Rect): boolean {
  const tolerance = 2;
  return inner.x >= outer.x - tolerance
    && inner.y >= outer.y - tolerance
    && inner.x + inner.w <= outer.x + outer.w + tolerance
    && inner.y + inner.h <= outer.y + outer.h + tolerance;
}

type PromoteVerdict = "promoted" | "not-contained" | "area" | "ratio" | "placeholder" | "no-block";

/**
 * A balloon can be detected twice: the whole balloon (translated into a full sentence) and one of
 * its lines (translated into a fragment). Only one of them ends up in a render group, and it is not
 * always the fuller one. Promote the orphaned parent translation so the balloon shows the sentence.
 */
export function promoteContainedTranslations(
  groups: TranslationGroup[],
  entries: TranslationEntry[],
  blockById: Map<number, TextBlock>,
  renderedById: Map<number, TranslationEntry>,
  skippedBlocks: Array<{ blockId: number; reason: string }>,
): void {
  const entryBlockIds = entries.map((entry) => entry.blockId);
  const diagnostics: Array<Record<string, unknown>> = [{ ...readPromoteDiagnostics(), called: true, groups: groups.length, groupCount: groups.length, entries: entryBlockIds, entryBlockIds, entryCount: entries.length, phase: "promote" }];
  publishPromoteDiagnostics(diagnostics);
  if (!groups.length) return;
  const groupedBlockIds = new Set(groups.flatMap((group) => group.entries.map((entry) => entry.blockId)));
  for (const orphan of entries) {
    if (groupedBlockIds.has(orphan.blockId)) continue;
    const orphanBlock = blockById.get(orphan.blockId);
    const orphanText = orphan.translatedText ?? "";
    const orphanLength = effectiveTranslatedLength(orphanText);
    const placeholder = isPlaceholderTranslation(orphanText);
    for (const group of groups) {
      const firstEntry = group.entries[0];
      const firstBlock = firstEntry ? blockById.get(firstEntry.blockId) : undefined;
      const contained = orphanBlock ? group.entries
        .map((entry) => ({ entry, block: blockById.get(entry.blockId) }))
        .find((candidate): candidate is { entry: TranslationEntry; block: TextBlock } => Boolean(candidate.block && rectContains(orphanBlock.rect, candidate.block.rect))) : undefined;
      const groupArea = area(group.rect);
      const groupRectRatio = orphanBlock && groupArea ? area(intersectRect(group.rect, orphanBlock.rect)) / groupArea : 0;
      const firstBlockArea = firstBlock ? area(firstBlock.rect) : 0;
      const firstBlockRatio = orphanBlock && firstBlock && firstBlockArea ? area(intersectRect(firstBlock.rect, orphanBlock.rect)) / firstBlockArea : 0;
      const containedAny = Boolean(contained);
      const containedFirst = Boolean(orphanBlock && firstBlock && (rectContains(orphanBlock.rect, firstBlock.rect) || firstBlockRatio >= 0.9));
      const matched = contained ?? (firstEntry && firstBlock ? { entry: firstEntry, block: firstBlock } : undefined);
      const containedLength = matched ? effectiveTranslatedLength(matched.entry.translatedText) : 0;
      const ratio = containedLength ? orphanLength / containedLength : 0;
      const areaOk = Boolean(orphanBlock && matched && area(orphanBlock.rect) >= area(matched.block.rect));
      const isContained = containedAny || groupRectRatio >= 0.9 || firstBlockRatio >= 0.9;
      let verdict: PromoteVerdict;
      if (placeholder) verdict = "placeholder";
      else if (!orphanBlock || !firstEntry || !firstBlock || !matched) verdict = "no-block";
      else if (!isContained) verdict = "not-contained";
      else if (!areaOk) verdict = "area";
      else if (orphanLength < 6 || orphanLength < containedLength * 1.3) verdict = "ratio";
      else verdict = "promoted";
      diagnostics.push({
        orphanBlock: orphan.blockId,
        groupFirstBlock: firstBlock?.id ?? null,
        groupRect: { ...group.rect },
        containedAny,
        containedFirst,
        groupRectRatio,
        areaOk,
        orphanLength,
        containedLength,
        ratio,
        verdict
      });
      if (verdict !== "promoted" || !matched || !orphanBlock) continue;
      for (const existingEntry of group.entries) {
        renderedById.set(existingEntry.id, { ...existingEntry, status: "skipped", warning: "superseded-by-parent" });
        skippedBlocks.push({ blockId: existingEntry.blockId, reason: "superseded-by-parent" });
      }
      const parentLayoutRect = orphanBlock.layoutRect ?? orphanBlock.rect;
      const existingEraseBlocks = group.eraseBlocks ?? group.blocks;
      const coverageBlocks = [...new Map([...existingEraseBlocks, orphanBlock].map((block) => [block.id, block])).values()];
      group.entries = [orphan];
      group.blocks = [orphanBlock];
      group.rect = orphanBlock.rect;
      group.layoutRect = expandRect(parentLayoutRect, 4);
      group.text = orphan.translatedText.trim();
      group.preferredLines = orphan.lines?.filter(Boolean) ?? orphan.translatedText.split(/\r?\n/u).filter(Boolean);
      group.sharedLayout = true;
      group.anchorRect = orphanBlock.anchorRect ?? parentLayoutRect;
      group.eraseBlocks = coverageBlocks;
      group.eraseRect = expandRect(unionRect(coverageBlocks.map(eraseRect)), 2);
      break;
    }
  }
  publishPromoteDiagnostics(diagnostics);
}

function area(rect: Rect): number {
  return Math.max(0, rect.w) * Math.max(0, rect.h);
}

function intersectRect(left: Rect, right: Rect): Rect {
  const x = Math.max(left.x, right.x);
  const y = Math.max(left.y, right.y);
  const rightEdge = Math.min(left.x + left.w, right.x + right.w);
  const bottomEdge = Math.min(left.y + left.h, right.y + right.h);
  return { x, y, w: Math.max(0, rightEdge - x), h: Math.max(0, bottomEdge - y) };
}
