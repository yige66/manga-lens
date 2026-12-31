import { DetectTimeoutError, type DetectOptions, type DetectResult, type ImageDataLike } from "../detect/detect.js";
import type { DetectImagePayload, MLMessage, MLResponse } from "../shared/contracts.js";
import { detectBlocksInBlobWorker } from "./detect-worker-client.js";

type DetectMessage = Extract<MLMessage, { type: "ML_DETECT_IMAGE" }>;
type DetectSender = (message: DetectMessage) => Promise<unknown>;
type BlobDetector = (imageData: ImageDataLike, options: DetectOptions) => Promise<DetectResult>;

export interface DetectRunnerDependencies {
  sendMessage?: DetectSender;
  detectInBlobWorker?: BlobDetector;
  warn?: (message: string, details: Record<string, string>) => void;
}

export class DetectUnavailableError extends Error {
  readonly code = "DETECT_UNAVAILABLE" as const;

  constructor(details: string) {
    super(`DETECT_UNAVAILABLE: ${details}`);
    this.name = "DetectUnavailableError";
  }
}

let requestSequence = 0;

export async function detectBlocksWithFallback(imageData: ImageDataLike, options: DetectOptions = {}, dependencies: DetectRunnerDependencies = {}): Promise<DetectResult> {
  const timeoutMs = Math.max(0, options.timeoutMs ?? 25_000);
  const sendMessage = dependencies.sendMessage ?? sendDetectionMessage;
  const detectInBlob = dependencies.detectInBlobWorker ?? detectBlocksInBlobWorker;
  let backgroundError: unknown;

  // The packaged MV3 extension uses JSON messages, which lose ArrayBuffer
  // contents. Keep pixels in the reader's dedicated worker on this route.
  const local = !dependencies.sendMessage && typeof chrome !== "undefined" &&
    chrome.runtime?.getManifest?.().manifest_version === 3;
  if (!local) {
    try {
      const response = await withRequestTimeout(sendMessage(buildDetectMessage(imageData, options)), timeoutMs);
      return parseDetectResponse(response, timeoutMs);
    } catch (error) {
      if (isDetectTimeout(error)) throw error;
      backgroundError = error;
    }
  }

  try {
    const result = await detectInBlob(imageData, options);
    if (!local) warn(dependencies, "DETECT_WORKER_FALLBACK", { route: "blob-worker", reason: safeError(backgroundError) });
    return result;
  } catch (error) {
    if (isDetectTimeout(error)) throw error;
    warn(dependencies, "DETECT_WORKER_FALLBACK", { route: "unavailable", reason: safeError(backgroundError ?? error), blob: safeError(error) });
    throw new DetectUnavailableError(`detection worker unavailable (${safeError(error)})`);
  }
}

function buildDetectMessage(imageData: ImageDataLike, options: DetectOptions): DetectMessage {
  const bytes = new Uint8Array(imageData.data.byteLength);
  bytes.set(imageData.data);
  const payload: DetectImagePayload = { width: imageData.width, height: imageData.height, data: bytes.buffer, options };
  return { type: "ML_DETECT_IMAGE", version: "1", requestId: nextRequestId(), payload };
}

function nextRequestId(): string {
  requestSequence += 1;
  const uuid = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}-${requestSequence}`;
  return `detect-${uuid}`;
}

function sendDetectionMessage(message: DetectMessage): Promise<unknown> {
  if (typeof chrome === "undefined" || !chrome.runtime?.sendMessage) return Promise.reject(new Error("DETECT_BACKGROUND_UNAVAILABLE"));
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        const runtimeError = chrome.runtime.lastError;
        if (runtimeError) reject(new Error(runtimeError.message || "DETECT_BACKGROUND_UNAVAILABLE"));
        else resolve(response);
      });
    } catch (error) {
      reject(error);
    }
  });
}

function withRequestTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new DetectTimeoutError(timeoutMs)), timeoutMs); });
  return Promise.race([promise, timeout]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
}

function parseDetectResponse(value: unknown, timeoutMs: number): DetectResult {
  const response = value as Partial<MLResponse<DetectResult>> | undefined;
  if (response?.ok === false && response.error) {
    if (response.error.code === "DETECT_TIMEOUT") throw new DetectTimeoutError(timeoutMs);
    if (response.error.code === "DETECT_UNAVAILABLE" || response.error.code === "DETECT_WORKER_UNAVAILABLE" || response.error.code === "DETECT_WORKER_ERROR") throw new Error(response.error.message || response.error.code);
    throw new Error(response.error.message || "DETECT_BACKGROUND_ERROR");
  }
  if (response?.ok !== true || !isDetectResult(response.payload)) throw new Error("DETECT_BACKGROUND_INVALID_RESPONSE");
  return response.payload;
}

function isDetectResult(value: unknown): value is DetectResult {
  return Boolean(value && typeof value === "object" && Array.isArray((value as DetectResult).blocks) && typeof (value as DetectResult).scale === "number" && typeof (value as DetectResult).ms === "number");
}

function isDetectTimeout(error: unknown): boolean { return error instanceof DetectTimeoutError || (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "DETECT_TIMEOUT"); }
function safeError(error: unknown): string { return (error instanceof Error ? error.message : String(error)).slice(0, 160); }
function warn(dependencies: DetectRunnerDependencies, message: string, details: Record<string, string>): void { (dependencies.warn ?? ((name, data) => console.warn(name, data)))(message, details); }
