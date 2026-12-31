import { DEFAULT_DETECT_TIMEOUT_MS, DetectTimeoutError, type DetectOptions, type DetectResult, type ImageDataLike } from "../detect/detect.js";

export interface DetectWorkerRequest {
  imageData: ImageDataLike;
  options: DetectOptions;
}

export type DetectWorkerResponse =
  | { ok: true; result: DetectResult }
  | { ok: false; error: { code?: string; message: string } };

export interface DetectWorkerLike {
  onmessage: ((event: MessageEvent<DetectWorkerResponse>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage(message: DetectWorkerRequest): void;
  terminate(): void;
}

export type DetectWorkerFactory = () => DetectWorkerLike;

export function detectBlocksInWorker(imageData: ImageDataLike, options: DetectOptions = {}, workerFactory: DetectWorkerFactory): Promise<DetectResult> {
  const timeoutMs = Math.max(0, options.timeoutMs ?? DEFAULT_DETECT_TIMEOUT_MS);
  const request: DetectWorkerRequest = {
    imageData: { data: imageData.data.slice(), width: imageData.width, height: imageData.height },
    options
  };

  return new Promise<DetectResult>((resolve, reject) => {
    let worker: DetectWorkerLike | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;

    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      if (!worker) return;
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
    };

    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      callback();
    };

    try {
      worker = workerFactory();
    } catch (error) {
      finish(() => reject(error));
      return;
    }

    worker.onmessage = (event) => {
      const response = event.data;
      if (response?.ok === true) {
        finish(() => resolve(response.result));
        return;
      }
      if (response?.ok === false && response.error) {
        finish(() => reject(errorFromWorker(response.error.code, response.error.message, timeoutMs)));
        return;
      }
      finish(() => reject(new Error("DETECT_WORKER_INVALID_RESPONSE")));
    };
    worker.onerror = (event) => finish(() => reject(new Error(event.message || "DETECT_WORKER_ERROR")));
    timer = setTimeout(() => finish(() => reject(new DetectTimeoutError(timeoutMs))), timeoutMs);

    try {
      worker.postMessage(request);
    } catch (error) {
      finish(() => reject(error));
    }
  });
}

export async function detectBlocksInBlobWorker(imageData: ImageDataLike, options: DetectOptions = {}): Promise<DetectResult> {
  const runtimeUrl = typeof chrome !== "undefined" && chrome.runtime?.getURL ? chrome.runtime.getURL("detect-worker.js") : undefined;
  if (!runtimeUrl || typeof Worker === "undefined" || typeof fetch === "undefined" || typeof Blob === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") throw new Error("DETECT_BLOB_WORKER_UNAVAILABLE");
  const response = await fetch(runtimeUrl);
  if (!response.ok) throw new Error(`DETECT_BLOB_WORKER_FETCH_FAILED:${response.status}`);
  const script = await response.text();
  const objectUrl = URL.createObjectURL(new Blob([script], { type: "text/javascript" }));
  try {
    const worker = new Worker(objectUrl) as unknown as DetectWorkerLike;
    return await detectBlocksInWorker(imageData, options, () => worker);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function errorFromWorker(code: string | undefined, message: string, timeoutMs: number): Error {
  if (code === "DETECT_TIMEOUT") return new DetectTimeoutError(timeoutMs);
  const error = new Error(message || "DETECT_WORKER_ERROR") as Error & { code?: string };
  if (code) error.code = code;
  return error;
}
