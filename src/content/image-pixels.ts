import type { MLResponse } from "../shared/contracts.js";
import { MAX_IMAGE_EDGE, MAX_IMAGE_PIXELS } from "../shared/validation.js";
import type { ImageEntry } from "./image-entry.js";

const cache = new Map<string, ImageData>();
const pending = new Map<string, Promise<ImageData>>();
let cachedBytes = 0;

export interface LoadedImage { imageData: ImageData; source: "canvas" | "fetch"; }

export async function readImage(entry: ImageEntry): Promise<LoadedImage> {
  const image = entry.element;
  const url = image.currentSrc || image.src;
  const generation = entry.generation;
  let fetching = false;
  if (entry.state.warning === "IMAGE_NOT_READY" || entry.state.warning === "IMAGE_BLANK") {
    entry.state.warning = undefined;
  }
  if (entry.state.warning === "image-cors-blocked") {
    entry.state.warning = undefined;
    image.removeAttribute("data-ml-err");
  }
  try {
    if (image.naturalWidth === 0 || !image.complete) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([image.decode(), new Promise<void>(resolve => { timer = setTimeout(resolve, 8000); })]);
      } catch {
        // A rejected decode can still leave drawable pixels.
      } finally {
        clearTimeout(timer);
      }
    }
    if (image.naturalWidth === 0) throw new Error("IMAGE_NOT_READY");
    try {
      return { imageData: drawPixels(image, image.naturalWidth, image.naturalHeight), source: "canvas" };
    } catch (error) {
      if (!(error instanceof Error) || error.name !== "SecurityError") throw error;
    }
    fetching = true;
    const cached = cache.get(url);
    if (cached) return { imageData: cached, source: "fetch" };
    let request = pending.get(url);
    if (!request) {
      request = fetchPixels(url).finally(() => pending.delete(url));
      pending.set(url, request);
    }
    return { imageData: await request, source: "fetch" };
  } catch (error) {
    if (entry.generation === generation && entry.element === image && (image.currentSrc || image.src) === url) {
      const summary = error instanceof Error ? error.message : String(error);
      if (summary === "IMAGE_BLANK" || summary === "IMAGE_NOT_READY") {
        entry.state.warning = summary;
      } else if (fetching) {
        entry.state.warning = "image-cors-blocked";
        image.dataset.mlErr = `${url.split(/[?#]/, 1)[0].slice(0, 300)}: ${summary}`.slice(0, 500);
      }
    }
    throw error;
  }
}

async function fetchPixels(url: string): Promise<ImageData> {
  const response: MLResponse<{ base64: string }> = await chrome.runtime.sendMessage({ type: "fetchImage", url });
  if (!response?.ok) throw new Error(response?.error?.message ?? "IMAGE_UNREADABLE");
  const binary = atob(response.payload.base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  // Let the decoder identify the format: a .png URL can carry JPEG bytes.
  const bitmap = await createImageBitmap(new Blob([bytes]));
  try {
    const { width, height } = bitmap;
    if (width > MAX_IMAGE_EDGE || height > MAX_IMAGE_EDGE || width * height > MAX_IMAGE_PIXELS) throw new Error("Image exceeds raster budget");
    const pixels = drawPixels(bitmap, width, height);
    // Bound retained RGBA data on long chapters.
    cache.set(url, pixels);
    cachedBytes += pixels.data.byteLength;
    for (const [key, value] of cache) {
      if (cachedBytes <= 64 * 1024 * 1024) break;
      cache.delete(key);
      cachedBytes -= value.data.byteLength;
    }
    return pixels;
  } finally {
    bitmap.close();
  }
}

function drawPixels(source: HTMLImageElement | ImageBitmap, width: number, height: number): ImageData {
  if (width * height <= 0) throw new Error("IMAGE_BLANK");
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("Canvas unavailable");
  context.drawImage(source, 0, 0);
  const pixels = context.getImageData(0, 0, width, height);
  if (pixels.width * pixels.height <= 0) throw new Error("IMAGE_BLANK");
  // Sample cell centers across the page, including on narrow images.
  let bright = 0;
  for (let i = 0; i < 64; i++) {
    const x = Math.floor((i % 8 + 0.5) * pixels.width / 8);
    const y = Math.floor((Math.floor(i / 8) + 0.5) * pixels.height / 8);
    const offset = (y * pixels.width + x) * 4;
    if (pixels.data[offset] >= 250 && pixels.data[offset + 1] >= 250 && pixels.data[offset + 2] >= 250) bright++;
  }
  // A tiny caption can fall between all 64 samples. Confirm before discarding it.
  if (bright === 64) {
    let white = true;
    for (let i = 0; i < pixels.data.length; i += 4) {
      if (pixels.data[i] < 250 || pixels.data[i + 1] < 250 || pixels.data[i + 2] < 250) { white = false; break; }
    }
    if (white) throw new Error("IMAGE_BLANK");
  }
  return pixels;
}
