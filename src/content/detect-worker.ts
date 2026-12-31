import { detectBlocks, type DetectOptions, type ImageDataLike } from "../detect/detect.js";
import type { DetectWorkerRequest, DetectWorkerResponse } from "./detect-worker-client.js";

type DetectWorkerScope = {
  onmessage: ((event: MessageEvent<DetectWorkerRequest>) => void) | null;
  postMessage: (message: DetectWorkerResponse) => void;
};

const scope = globalThis as unknown as DetectWorkerScope;

scope.onmessage = (event) => {
  try {
    const request = parseRequest(event.data);
    const result = detectBlocks(request.imageData, request.options);
    scope.postMessage({ ok: true, result });
  } catch (error) {
    const value = error as { code?: unknown; message?: unknown };
    scope.postMessage({
      ok: false,
      error: {
        code: typeof value.code === "string" ? value.code : undefined,
        message: value.message ? String(value.message) : String(error)
      }
    });
  }
};

function parseRequest(value: unknown): DetectWorkerRequest {
  if (!isRecord(value) || !isRecord(value.imageData)) throw new Error("DETECT_WORKER_INVALID_REQUEST");
  const { data, width, height } = value.imageData;
  if (!(data instanceof Uint8Array || data instanceof Uint8ClampedArray) || typeof width !== "number" || typeof height !== "number" || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
    throw new Error("DETECT_WORKER_INVALID_REQUEST");
  }
  const pixels = width * height;
  if (data.length !== pixels && data.length !== pixels * 4) throw new Error("DETECT_WORKER_INVALID_REQUEST");
  const options = isRecord(value.options) ? value.options as DetectOptions : {};
  return { imageData: { data, width, height } as ImageDataLike, options };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object";
}
