import type { ImageDataLike } from "../detect/detect.js";
import type { TextBlock } from "../shared/contracts.js";
import { isSignLikeGroup } from "../render/quality.js";

export interface ContactSheetContext {
  fillStyle: string;
  font: string;
  textBaseline: CanvasTextBaseline | string;
  strokeStyle: string;
  lineWidth: number;
  fillRect(x: number, y: number, width: number, height: number): void;
  strokeRect(x: number, y: number, width: number, height: number): void;
  fillText(text: string, x: number, y: number): void;
  putImageData(image: unknown, dx: number, dy: number): void;
  drawImage(image: unknown, sx: number, sy: number, sw: number, sh: number, dx: number, dy: number, dw: number, dh: number): void;
}

export interface ContactSheetCanvas {
  width: number;
  height: number;
  getContext(kind: "2d"): ContactSheetContext | null;
  toDataURL(type?: string, quality?: number): string;
}

export interface ContactSheetCanvasFactory {
  createCanvas(width: number, height: number): ContactSheetCanvas;
  createImageData(data: Uint8ClampedArray, width: number, height: number): unknown;
}

export interface ContactSheetResult {
  dataUrl: string;
  width: number;
  height: number;
  columns: number;
  rows: number;
  cellWidth: number;
  cellHeight: number;
  labelHeight: number;
}

const CELL_WIDTH = 120;
const CELL_HEIGHT = 100;
const LABEL_HEIGHT = 18;
const CELL_CROP_PADDING = 12;
const CROP_PADDING = 6;
const MAX_SHEET_WIDTH = 800;
const JPEG_QUALITY = 0.7;
const RETRY_CELL_WIDTH = 320;
const RETRY_CELL_HEIGHT = 240;
const RETRY_LABEL_HEIGHT = 24;

export function buildContactSheet(imageData: ImageDataLike, blocks: TextBlock[], factory: ContactSheetCanvasFactory = browserCanvasFactory()): ContactSheetResult {
  const columns = Math.max(1, Math.min(3, blocks.length));
  const rows = Math.ceil(Math.max(1, blocks.length) / columns);
  const width = Math.min(MAX_SHEET_WIDTH, columns * CELL_WIDTH);
  const height = rows * (CELL_HEIGHT + LABEL_HEIGHT);
  const canvas = factory.createCanvas(width, height);
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Contact sheet canvas unavailable");
  context.fillStyle = "rgb(255,255,255)";
  context.fillRect(0, 0, width, height);

  const source = factory.createCanvas(imageData.width, imageData.height);
  const sourceContext = source.getContext("2d");
  if (!sourceContext) throw new Error("Contact sheet source canvas unavailable");
  sourceContext.putImageData(factory.createImageData(new Uint8ClampedArray(imageData.data), imageData.width, imageData.height), 0, 0);

  blocks.forEach((block, index) => {
    const column = index % columns;
    const row = Math.floor(index / columns);
    const cellX = column * CELL_WIDTH;
    const cellY = row * (CELL_HEIGHT + LABEL_HEIGHT);
    context.strokeStyle = "rgb(180,180,180)";
    context.lineWidth = 1;
    context.strokeRect(cellX + 0.5, cellY + 0.5, CELL_WIDTH - 1, CELL_HEIGHT + LABEL_HEIGHT - 1);
    context.fillStyle = "rgb(0,0,0)";
    context.font = "bold 16px sans-serif";
    context.textBaseline = "top";
    const sourceId = "sourceId" in block && Number.isInteger((block as TextBlock & { sourceId?: unknown }).sourceId)
      ? (block as TextBlock & { sourceId: number }).sourceId
      : block.id;
    context.fillText(`#${sourceId}`, cellX + 6, cellY + 2);

    const signSource = block.sourceText || block.sourceLines.join(" ");
    const signPaddingY = isSignLikeGroup(signSource, block.rect) ? block.rect.h * 0.25 : 0;
    const cropBlock = findContainingCropBlock(block, blocks, index);
    const { cropX, cropY, cropWidth, cropHeight } = getCellCrop(imageData, cropBlock, signPaddingY);
    if (cropWidth <= 0 || cropHeight <= 0) return;
    const scale = Math.min((CELL_WIDTH - 12) / cropWidth, (CELL_HEIGHT - 12) / cropHeight, 3);
    const drawWidth = cropWidth * scale;
    const drawHeight = cropHeight * scale;
    context.drawImage(source, cropX, cropY, cropWidth, cropHeight, cellX + (CELL_WIDTH - drawWidth) / 2, cellY + LABEL_HEIGHT + (CELL_HEIGHT - drawHeight) / 2, drawWidth, drawHeight);
  });

  return { dataUrl: canvas.toDataURL("image/jpeg", JPEG_QUALITY), width, height, columns, rows, cellWidth: CELL_WIDTH, cellHeight: CELL_HEIGHT, labelHeight: LABEL_HEIGHT };
}

function findContainingCropBlock(block: TextBlock, blocks: TextBlock[], blockIndex: number): TextBlock {
  const childArea = rectArea(block.rect);
  if (childArea <= 0) return block;
  let selected: TextBlock | undefined;
  let selectedArea = Number.POSITIVE_INFINITY;
  for (let index = 0; index < blocks.length; index += 1) {
    if (index === blockIndex) continue;
    const candidate = blocks[index];
    const candidateArea = rectArea(candidate.rect);
    if (candidateArea < childArea * 4 || candidateArea >= selectedArea || !hasAllowedAspectRatio(candidate.rect)) continue;
    if (intersectionArea(block.rect, candidate.rect) / childArea < 0.9) continue;
    selected = candidate;
    selectedArea = candidateArea;
  }
  return selected ?? block;
}

function rectArea(rect: TextBlock["rect"]): number {
  return Math.max(0, rect.w) * Math.max(0, rect.h);
}

function hasAllowedAspectRatio(rect: TextBlock["rect"]): boolean {
  if (rect.w <= 0 || rect.h <= 0) return false;
  return Math.max(rect.w / rect.h, rect.h / rect.w) <= 3.0;
}

function intersectionArea(left: TextBlock["rect"], right: TextBlock["rect"]): number {
  const width = Math.max(0, Math.min(left.x + left.w, right.x + right.w) - Math.max(left.x, right.x));
  const height = Math.max(0, Math.min(left.y + left.h, right.y + right.h) - Math.max(left.y, right.y));
  return width * height;
}

function getCellCrop(imageData: ImageDataLike, block: TextBlock, signPaddingY: number): { cropX: number; cropY: number; cropWidth: number; cropHeight: number } {
  const maxWidth = Math.max(1, Math.floor(block.rect.w * 1.6));
  const maxHeight = Math.max(1, Math.floor(block.rect.h * 1.6));
  const padX = Math.min(CELL_CROP_PADDING, Math.max(0, (maxWidth - block.rect.w) / 2));
  const padY = Math.min(CELL_CROP_PADDING, Math.max(0, (maxHeight - block.rect.h) / 2));
  const left = Math.floor(block.rect.x - padX);
  const top = Math.floor(block.rect.y - padY - signPaddingY);
  const right = Math.ceil(block.rect.x + block.rect.w + padX);
  const bottom = Math.ceil(block.rect.y + block.rect.h + padY + signPaddingY * 2);
  let cropX = Math.max(0, left);
  let cropRight = Math.min(imageData.width, right);
  if (left < 0) cropRight = Math.min(imageData.width, cropX + maxWidth);
  let cropY = Math.max(0, top);
  let cropBottom = Math.min(imageData.height, bottom);
  if (top < 0) cropBottom = Math.min(imageData.height, cropY + maxHeight);
  cropRight = Math.min(cropRight, cropX + maxWidth);
  cropBottom = Math.min(cropBottom, cropY + maxHeight);
  const cropWidth = Math.min(imageData.width - cropX, maxWidth, cropRight - cropX);
  const cropHeight = Math.min(imageData.height - cropY, maxHeight, cropBottom - cropY);
  return { cropX, cropY, cropWidth, cropHeight };
}

/** Clamp both edges before scaling so padding never shifts a crop near the page edge. */
export function buildSkippedCrop(image: ImageDataLike, { rect }: TextBlock, factory = browserCanvasFactory()): string {
  const x = Math.max(0, Math.floor(rect.x - 16));
  const y = Math.max(0, Math.floor(rect.y - 16));
  const w = Math.min(image.width, Math.ceil(rect.x + rect.w + 16)) - x;
  const h = Math.min(image.height, Math.ceil(rect.y + rect.h + 16)) - y;
  const pixels = new Uint8ClampedArray(w * h * 4);
  for (let row = 0; row < h; row++) {
    const start = ((y + row) * image.width + x) * 4;
    pixels.set(image.data.subarray(start, start + w * 4), row * w * 4);
  }
  const source = factory.createCanvas(w, h);
  const width = Math.round(w * 1.5);
  const height = Math.round(h * 1.5);
  const canvas = factory.createCanvas(width, height);
  const input = source.getContext("2d");
  const output = canvas.getContext("2d");
  if (!input || !output) throw new Error("Skipped crop canvas unavailable");
  input.putImageData(factory.createImageData(pixels, w, h), 0, 0);
  output.drawImage(source, 0, 0, w, h, 0, 0, width, height);
  return canvas.toDataURL("image/jpeg", JPEG_QUALITY);
}

/** Build a deliberately larger crop for a single provider-empty retry. */
export function buildSingleBlockCrop(imageData: ImageDataLike, block: TextBlock, factory: ContactSheetCanvasFactory = browserCanvasFactory()): ContactSheetResult {
  const width = RETRY_CELL_WIDTH;
  const height = RETRY_CELL_HEIGHT + RETRY_LABEL_HEIGHT;
  const canvas = factory.createCanvas(width, height);
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Retry crop canvas unavailable");
  context.fillStyle = "rgb(255,255,255)";
  context.fillRect(0, 0, width, height);
  context.strokeStyle = "rgb(180,180,180)";
  context.lineWidth = 1;
  context.strokeRect(0.5, 0.5, width - 1, height - 1);
  context.fillStyle = "rgb(0,0,0)";
  context.font = "bold 18px sans-serif";
  context.textBaseline = "top";
  const sourceId = "sourceId" in block && Number.isInteger((block as TextBlock & { sourceId?: unknown }).sourceId)
    ? (block as TextBlock & { sourceId: number }).sourceId
    : block.id;
  context.fillText(`#${sourceId}`, 8, 3);

  const source = factory.createCanvas(imageData.width, imageData.height);
  const sourceContext = source.getContext("2d");
  if (!sourceContext) throw new Error("Retry crop source canvas unavailable");
  sourceContext.putImageData(factory.createImageData(new Uint8ClampedArray(imageData.data), imageData.width, imageData.height), 0, 0);
  const signPaddingY = isSignLikeGroup(block.sourceText || block.sourceLines.join(" "), block.rect) ? block.rect.h * 0.25 : 0;
  const cropX = Math.max(0, Math.floor(block.rect.x - CROP_PADDING));
  const cropY = Math.max(0, Math.floor(block.rect.y - CROP_PADDING - signPaddingY));
  const cropWidth = Math.min(imageData.width - cropX, Math.ceil(block.rect.w + CROP_PADDING * 2));
  const cropHeight = Math.min(imageData.height - cropY, Math.ceil(block.rect.h + CROP_PADDING * 2 + signPaddingY * 2));
  if (cropWidth > 0 && cropHeight > 0) {
    const scale = Math.min((width - 16) / cropWidth, (RETRY_CELL_HEIGHT - 16) / cropHeight, 6);
    const drawWidth = cropWidth * scale;
    const drawHeight = cropHeight * scale;
    context.drawImage(source, cropX, cropY, cropWidth, cropHeight, (width - drawWidth) / 2, RETRY_LABEL_HEIGHT + (RETRY_CELL_HEIGHT - drawHeight) / 2, drawWidth, drawHeight);
  }
  return { dataUrl: canvas.toDataURL("image/jpeg", JPEG_QUALITY), width, height, columns: 1, rows: 1, cellWidth: width, cellHeight: RETRY_CELL_HEIGHT, labelHeight: RETRY_LABEL_HEIGHT };
}

function browserCanvasFactory(): ContactSheetCanvasFactory {
  return {
    createCanvas(width, height) {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      return canvas as unknown as ContactSheetCanvas;
    },
    createImageData(data, width, height) { return new ImageData(new Uint8ClampedArray(data) as unknown as ImageDataArray, width, height); }
  };
}
