import { markEntryFailed, type ImageEntry } from "./image-entry.js";

export type ProcessingPhase = "detecting" | "translating" | "rendering";

export const DETECT_TIMEOUT_MS = 25_000;
export const TRANSLATION_TIMEOUT_MARGIN_MS = 30_000;
export const MIN_TRANSLATION_TIMEOUT_MS = 60_000;
export const RENDER_TIMEOUT_MS = 30_000;
/** Backwards-compatible alias for the detection budget. */
export const PHASE_TIMEOUT_MS = DETECT_TIMEOUT_MS;

const TIMEOUT_CODES: Record<ProcessingPhase, string> = {
  detecting: "DETECT_TIMEOUT",
  translating: "TRANSLATE_TIMEOUT",
  rendering: "RENDER_TIMEOUT"
};

export function phaseTimeoutMs(phase: ProcessingPhase, providerTimeoutMs = 0): number {
  if (phase === "detecting") return DETECT_TIMEOUT_MS;
  if (phase === "rendering") return RENDER_TIMEOUT_MS;
  const providerBudget = Number.isFinite(providerTimeoutMs) ? Math.max(0, providerTimeoutMs) : 0;
  return Math.max(MIN_TRANSLATION_TIMEOUT_MS, providerBudget + TRANSLATION_TIMEOUT_MARGIN_MS);
}

export class PhaseTimeoutError extends Error {
  readonly code: string;

  constructor(readonly phase: ProcessingPhase, timeoutMs: number) {
    const code = TIMEOUT_CODES[phase];
    super(`${code}: ${phase} phase exceeded ${timeoutMs}ms`);
    this.name = "PhaseTimeoutError";
    this.code = code;
  }
}

export class BatchTimeoutError extends Error {
  readonly code = "BATCH_TIMEOUT";

  constructor(readonly timeoutMs: number) {
    super(`batch-timeout: translating batch exceeded ${timeoutMs}ms`);
    this.name = "BatchTimeoutError";
  }
}

export function phaseErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  const message = String(error);
  return message && message !== "undefined" ? message : "Translation failed";
}

export async function withEntryFailureBoundary<T>(getEntry: () => ImageEntry, operation: () => T | PromiseLike<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    markEntryFailed(getEntry(), phaseErrorMessage(error));
    throw error;
  } finally {
    const entry = getEntry();
    if (entry.phase === "detecting" || entry.phase === "translating" || entry.phase === "rendering") {
      markEntryFailed(entry, entry.state.errors[0] ?? "Translation failed");
    }
  }
}

export function withPhaseTimeout<T>(phase: ProcessingPhase, operation: (signal: AbortSignal) => T | PromiseLike<T>, timeoutMs = phaseTimeoutMs(phase)): Promise<T> {
  const boundedTimeout = Math.max(0, timeoutMs);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = Promise.resolve().then(() => operation(controller.signal));
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new PhaseTimeoutError(phase, boundedTimeout));
    }, boundedTimeout);
  });
  return Promise.race([work, timeout]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
}

export function withBatchTimeout<T>(operation: (signal: AbortSignal) => T | PromiseLike<T>, timeoutMs: number, parentSignal?: AbortSignal): Promise<T> {
  const boundedTimeout = Math.max(1, timeoutMs);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let parentAbort: (() => void) | undefined;
  const work = Promise.resolve().then(() => operation(controller.signal));
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new BatchTimeoutError(boundedTimeout));
    }, boundedTimeout);
  });
  const parent = parentSignal ? new Promise<never>((_, reject) => {
    parentAbort = () => {
      controller.abort();
      reject(new Error("TRANSLATE_ABORTED"));
    };
    if (parentSignal.aborted) parentAbort();
    else parentSignal.addEventListener("abort", parentAbort, { once: true });
  }) : undefined;
  return Promise.race(parent ? [work, timeout, parent] : [work, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
    if (parentSignal && parentAbort) parentSignal.removeEventListener("abort", parentAbort);
  });
}

/** Compose a provider request signal with the entry's absolute translation budget. */
export function withTranslationBudgetSignal<T>(deadline: number, batchSignal: AbortSignal, operation: (signal: AbortSignal) => T | PromiseLike<T>): Promise<T> {
  const budgetController = new AbortController();
  const remaining = deadline - Date.now();
  let budgetTimer: ReturnType<typeof setTimeout> | undefined;
  if (remaining <= 0) budgetController.abort();
  else budgetTimer = setTimeout(() => budgetController.abort(), remaining);
  const signal = AbortSignal.any([batchSignal, budgetController.signal]);
  return Promise.resolve().then(() => operation(signal)).finally(() => {
    if (budgetTimer !== undefined) clearTimeout(budgetTimer);
  });
}
