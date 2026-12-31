import type { ErrorCode, ProviderConfig, ProviderRequest, ProviderResult } from "./contracts.js";
import { validateConfig } from "./validation.js";

export class ProviderError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly status?: number;

  constructor(code: ErrorCode, message: string, retryable: boolean, status?: number) {
    super(message);
    this.name = "ProviderError";
    this.code = code;
    this.retryable = retryable;
    this.status = status;
  }
}

export interface ImageProvider {
  readonly id: string;
  readonly kind: ProviderConfig["kind"];
  validateConfig(config: ProviderConfig): boolean;
  translateImage(request: ProviderRequest, signal?: AbortSignal): Promise<ProviderResult>;
}

export function isProviderConfigValid(config: ProviderConfig): boolean { return validateConfig(config); }

export function providerCacheKey(input: {
  pageId?: string;
  sourceIdentity: string;
  generation?: number;
  width: number;
  height: number;
  detectorVersion: string;
  provider: string;
  sourceLang: string;
  targetLang: string;
  glossaryIdentity?: string;
  styleVersion?: string;
  blockScope?: string;
}): string {
  return JSON.stringify([
    input.pageId ?? "",
    input.sourceIdentity,
    input.generation ?? 0,
    input.width,
    input.height,
    input.detectorVersion,
    input.provider,
    input.sourceLang,
    input.targetLang,
    input.glossaryIdentity ?? "",
    input.styleVersion ?? "s2-default",
    input.blockScope ?? ""
  ]);
}

export function providerErrorFromUnknown(error: unknown, fallback = "Provider request failed"): ProviderError {
  if (error instanceof ProviderError) return error;
  if (error instanceof DOMException && error.name === "AbortError") return new ProviderError("PROVIDER_TIMEOUT", "Provider request timed out", true);
  return new ProviderError("PROVIDER_REJECTED", fallback, true);
}