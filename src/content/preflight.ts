import type { MLMessage, MLResponse } from "../shared/contracts.js";
import type { RecognizedRegion } from "../detect/recognition.js";
import { readImage } from "./image-pixels.js";
import type { ImageEntry } from "./image-entry.js";

/** Preflight stays local in both modes. Retain only text anchors at native
 * coordinates so a long reader need not keep each decoded page in memory. */
export async function recognizeImage(entry: ImageEntry): Promise<RecognizedRegion[]> {
  const { imageData } = await readImage(entry);
  const { width, height, data } = imageData;
  let min = 255, max = 0;
  for (let i = 0; i < data.length; i += 4) {
    const value = (data[i] + data[i+1] + data[i+2]) / 3;
    min = Math.min(min, value);
    max = Math.max(max, value);
    if (max - min >= 24) break;
  }
  if (max - min < 24) return [];
  const scale = Math.min(1, 2400 / Math.max(width, height), Math.sqrt(4_000_000 / (width * height)));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.floor(width * scale));
  canvas.height = Math.max(1, Math.floor(height * scale));
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("OCR canvas unavailable");
  const bitmap = await createImageBitmap(imageData);
  try {
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  } finally { bitmap.close(); }
  const requestId = crypto.randomUUID();
  const reply: MLResponse<RecognizedRegion[]> = await chrome.runtime.sendMessage({
    type: "ML_RECOGNIZE", version: "1", requestId, payload: { dataUrl: canvas.toDataURL("image/png") }
  } satisfies MLMessage);
  if (!reply?.ok || reply.requestId !== requestId) throw new Error("OCR unavailable");
  const sx = width / canvas.width, sy = height / canvas.height;
  return reply.payload.map(({ rect: r, ...item }) => {
    const x = Math.floor(r.x * sx), y = Math.floor(r.y * sy);
    return { ...item, rect: { x, y, w: Math.ceil((r.x + r.w) * sx) - x, h: Math.ceil((r.y + r.h) * sy) - y } };
  });
}
