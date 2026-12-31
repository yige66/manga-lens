import type { NaturalSize, Rect } from "../shared/contracts.js";

export type ObjectFit = "fill" | "contain" | "cover" | "none";
export interface Insets { top: number; right: number; bottom: number; left: number; }
export interface ImageGeometry {
  borderBox: Rect;
  contentRect: Rect;
  renderedRect: Rect;
  natural: NaturalSize;
  objectFit: ObjectFit;
  objectPosition: { x: number; y: number };
  clipRect?: Rect;
  dpr: number;
}

const zeroInsets: Insets = { top: 0, right: 0, bottom: 0, left: 0 };

export function createImageGeometry(input: {
  borderBox: Rect;
  natural: NaturalSize;
  padding?: Partial<Insets>;
  border?: Partial<Insets>;
  objectFit?: ObjectFit;
  objectPosition?: { x: number; y: number } | string;
  clipRect?: Rect;
  dpr?: number;
}): ImageGeometry {
  const padding = { ...zeroInsets, ...input.padding };
  const border = { ...zeroInsets, ...input.border };
  const contentRect: Rect = {
    x: input.borderBox.x + border.left + padding.left,
    y: input.borderBox.y + border.top + padding.top,
    w: Math.max(0, input.borderBox.w - border.left - border.right - padding.left - padding.right),
    h: Math.max(0, input.borderBox.h - border.top - border.bottom - padding.top - padding.bottom)
  };
  const objectFit = input.objectFit ?? "fill";
  const objectPosition = parseObjectPosition(input.objectPosition ?? { x: 0.5, y: 0.5 });
  const renderedSize = fitSize(input.natural, contentRect, objectFit);
  const renderedRect: Rect = {
    x: contentRect.x + (contentRect.w - renderedSize.w) * objectPosition.x,
    y: contentRect.y + (contentRect.h - renderedSize.h) * objectPosition.y,
    w: renderedSize.w,
    h: renderedSize.h
  };
  return { ...input, padding, border, contentRect, renderedRect, objectFit, objectPosition, dpr: input.dpr ?? 1 } as ImageGeometry;
}

export function fitSize(natural: NaturalSize, content: Rect, objectFit: ObjectFit): { w: number; h: number } {
  if (objectFit === "none") return { w: natural.width, h: natural.height };
  if (objectFit === "fill") return { w: content.w, h: content.h };
  const ratio = natural.width / natural.height;
  const containScale = Math.min(content.w / natural.width, content.h / natural.height);
  const scale = objectFit === "cover" ? Math.max(content.w / natural.width, content.h / natural.height) : containScale;
  if (!Number.isFinite(scale) || scale <= 0) return { w: 0, h: 0 };
  if (objectFit === "contain" || objectFit === "cover") return { w: natural.width * scale, h: natural.height * scale };
  return { w: content.w, h: content.w / ratio };
}

export function parseObjectPosition(value: { x: number; y: number } | string): { x: number; y: number } {
  if (typeof value === "object") return { x: clamp01(value.x), y: clamp01(value.y) };
  const [x, y = "50%"] = value.trim().split(/\s+/);
  return { x: parsePositionToken(x), y: parsePositionToken(y) };
}

function parsePositionToken(token: string): number {
  if (token === "left" || token === "top") return 0;
  if (token === "center") return 0.5;
  if (token === "right" || token === "bottom") return 1;
  const numeric = Number.parseFloat(token);
  return clamp01(Number.isFinite(numeric) ? (token.endsWith("%") ? numeric / 100 : numeric) : 0.5);
}

function clamp01(value: number): number { return Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0.5)); }

export function mapImageBox(box: Rect, geometry: ImageGeometry, direction: "natural-to-display" | "display-to-natural"): Rect {
  return direction === "natural-to-display" ? mapNaturalToDisplay(box, geometry) : mapDisplayToNatural(box, geometry);
}

export function mapNaturalToDisplay(box: Rect, geometry: ImageGeometry): Rect {
  const sx = geometry.renderedRect.w / geometry.natural.width;
  const sy = geometry.renderedRect.h / geometry.natural.height;
  const mapped = { x: geometry.renderedRect.x + box.x * sx, y: geometry.renderedRect.y + box.y * sy, w: box.w * sx, h: box.h * sy };
  return geometry.clipRect ? intersectRect(mapped, geometry.clipRect) : mapped;
}

export function mapDisplayToNatural(box: Rect, geometry: ImageGeometry): Rect {
  const sx = geometry.natural.width / geometry.renderedRect.w;
  const sy = geometry.natural.height / geometry.renderedRect.h;
  const mapped = { x: (box.x - geometry.renderedRect.x) * sx, y: (box.y - geometry.renderedRect.y) * sy, w: box.w * sx, h: box.h * sy };
  return { x: Math.max(0, Math.min(geometry.natural.width, mapped.x)), y: Math.max(0, Math.min(geometry.natural.height, mapped.y)), w: Math.max(0, Math.min(geometry.natural.width - Math.max(0, mapped.x), mapped.w)), h: Math.max(0, Math.min(geometry.natural.height - Math.max(0, mapped.y), mapped.h)) };
}

export function normalizedBox(rect: Rect, natural: NaturalSize): [number, number, number, number] {
  return [rect.x / natural.width * 1000, rect.y / natural.height * 1000, rect.w / natural.width * 1000, rect.h / natural.height * 1000].map((value) => Math.round(value * 100) / 100) as [number, number, number, number];
}

export function rectFromNormalizedBox(box: [number, number, number, number], natural: NaturalSize): Rect {
  return { x: box[0] * natural.width / 1000, y: box[1] * natural.height / 1000, w: box[2] * natural.width / 1000, h: box[3] * natural.height / 1000 };
}

export function rasterSize(natural: NaturalSize, dpr: number, maxEdge = 4096, maxPixels = 16_000_000): { width: number; height: number; scale: number } {
  const requested = Math.max(0.01, dpr);
  const scale = Math.min(requested, maxEdge / natural.width, maxEdge / natural.height, Math.sqrt(maxPixels / (natural.width * natural.height)));
  return { width: Math.max(1, Math.round(natural.width * scale)), height: Math.max(1, Math.round(natural.height * scale)), scale };
}

export function intersectRect(a: Rect, b: Rect): Rect {
  const x = Math.max(a.x, b.x); const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.w, b.x + b.w); const bottom = Math.min(a.y + a.h, b.y + b.h);
  return { x, y, w: Math.max(0, right - x), h: Math.max(0, bottom - y) };
}

export function isImageOccluded(element: Element, x: number, y: number, doc: Document = element.ownerDocument): boolean {
  const top = doc.elementFromPoint(x, y);
  return !!top && top !== element && !element.contains(top);
}

export function getImageGeometry(image: HTMLImageElement): ImageGeometry {
  const rect = image.getBoundingClientRect();
  const style = getComputedStyle(image);
  const parse = (value: string) => Number.parseFloat(value) || 0;
  const border: Insets = { top: parse(style.borderTopWidth), right: parse(style.borderRightWidth), bottom: parse(style.borderBottomWidth), left: parse(style.borderLeftWidth) };
  const padding: Insets = { top: parse(style.paddingTop), right: parse(style.paddingRight), bottom: parse(style.paddingBottom), left: parse(style.paddingLeft) };
  return createImageGeometry({ borderBox: { x: rect.left, y: rect.top, w: rect.width, h: rect.height }, natural: { width: image.naturalWidth, height: image.naturalHeight }, padding, border, objectFit: (style.objectFit as ObjectFit) || "fill", objectPosition: style.objectPosition, dpr: window.devicePixelRatio || 1 });
}
