import { describe, expect, it, vi } from "vitest";
import { markEntryFailed, resetEntryForRetry, type ImageEntry } from "../src/content/image-entry.js";
import {
  DETECT_TIMEOUT_MS,
  MIN_TRANSLATION_TIMEOUT_MS,
  RENDER_TIMEOUT_MS,
  TRANSLATION_TIMEOUT_MARGIN_MS,
  BatchTimeoutError,
  PhaseTimeoutError,
  phaseTimeoutMs,
  withEntryFailureBoundary,
  withBatchTimeout,
  withPhaseTimeout,
  withTranslationBudgetSignal
} from "../src/content/phase.js";

describe("phase watchdogs", () => {
  it("aborts only a timed out batch and reports batch-timeout", async () => {
    let aborted = false;
    await expect(withBatchTimeout((signal) => new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => { aborted = true; reject(new BatchTimeoutError(5)); }, { once: true });
    }), 5)).rejects.toMatchObject({ code: "BATCH_TIMEOUT" });
    expect(aborted).toBe(true);
  });

  it.each(["readImage", "detectBlocks"])("marks a %s throw as failed and permits a retry", async (operationName) => {
    const entry = {
      generation: 0,
      phase: "idle",
      state: { phase: "idle", generation: 0, errors: [], showingTranslation: false, updatedAt: 0 }
    } as unknown as ImageEntry;
    let attempts = 0;

    const attempt = () => {
      attempts += 1;
      entry.phase = "detecting";
      entry.state.phase = "detecting";
      if (attempts === 1) throw new Error(`${operationName}: Image left the document`);
      entry.phase = "ready";
      entry.state.phase = "ready";
      return entry.state.pageId;
    };

    await expect(withEntryFailureBoundary(() => entry, attempt)).rejects.toThrow("Image left the document");
    expect(entry.phase).toBe("failed");
    expect(entry.state.phase).toBe("failed");
    expect(entry.state.errors).toEqual([`${operationName}: Image left the document`]);

    await expect(withEntryFailureBoundary(() => entry, attempt)).resolves.toBeUndefined();
    expect(attempts).toBe(2);
    expect(entry.phase).toBe("ready");
    expect(entry.state.phase).toBe("ready");
  });

  it("moves a stuck detection to failed and leaves it retryable", async () => {
    const entry = {
      generation: 0,
      phase: "detecting",
      state: { phase: "detecting", generation: 0, errors: [], showingTranslation: true, updatedAt: 0 }
    } as unknown as ImageEntry;

    let timeout: unknown;
    try {
      await withPhaseTimeout("detecting", () => new Promise<never>(() => undefined), 5);
    } catch (error) {
      timeout = error;
    }

    expect(timeout).toBeInstanceOf(PhaseTimeoutError);
    expect((timeout as PhaseTimeoutError).code).toBe("DETECT_TIMEOUT");
    markEntryFailed(entry, (timeout as Error).message);
    expect(entry.phase).toBe("failed");
    expect(entry.state.phase).toBe("failed");
    expect(entry.state.errors[0]).toContain("DETECT_TIMEOUT");

    resetEntryForRetry(entry, "retry after detection timeout");
    expect(entry.phase).toBe("idle");
    expect(entry.state.phase).toBe("idle");
    expect(entry.state.errors).toEqual(["retry after detection timeout"]);

    await expect(withPhaseTimeout("detecting", () => Promise.resolve("retry succeeded"), 5)).resolves.toBe("retry succeeded");
  });

  it("derives independent phase budgets from the provider timeout", () => {
    expect(phaseTimeoutMs("detecting", 180_000)).toBe(DETECT_TIMEOUT_MS);
    expect(phaseTimeoutMs("rendering", 180_000)).toBe(RENDER_TIMEOUT_MS);
    expect(phaseTimeoutMs("translating", 30_000)).toBe(MIN_TRANSLATION_TIMEOUT_MS);
    expect(phaseTimeoutMs("translating", 120_000)).toBe(120_000 + TRANSLATION_TIMEOUT_MARGIN_MS);
    expect(phaseTimeoutMs("translating", 0)).toBe(MIN_TRANSLATION_TIMEOUT_MS);
  });

  it("allows a 60-second provider response when the old 25-second watchdog would fire", async () => {
    vi.useFakeTimers();
    try {
      const providerResponse = new Promise<string>((resolve) => setTimeout(() => resolve("translated"), 60_000));
      const operation = withPhaseTimeout("translating", () => providerResponse, phaseTimeoutMs("translating", 31_000));
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(operation).resolves.toBe("translated");
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts the translating phase and discards a late provider response", async () => {
    vi.useFakeTimers();
    try {
      let resolveProvider!: (value: { requestId: string }) => void;
      let accepted = false;
      const providerResponse = new Promise<{ requestId: string }>((resolve) => { resolveProvider = resolve; });
      const operation = withPhaseTimeout("translating", async (signal) => {
        const result = await providerResponse;
        if (signal.aborted || result.requestId !== "active") return undefined;
        accepted = true;
        return result.requestId;
      }, 25);

      const timeout = expect(operation).rejects.toMatchObject({ code: "TRANSLATE_TIMEOUT" });
      await vi.advanceTimersByTimeAsync(25);
      await timeout;
      resolveProvider({ requestId: "active" });
      await Promise.resolve();
      await Promise.resolve();
      expect(accepted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts an in-flight request when the translation budget expires", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    let combinedSignal!: AbortSignal;
    try {
      const operation = withTranslationBudgetSignal(100, new AbortController().signal, (signal) => {
        combinedSignal = signal;
        return new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error("TRANSLATE_ABORTED")), { once: true }));
      });
      await Promise.resolve();
      const rejection = expect(operation).rejects.toThrow("TRANSLATE_ABORTED");
      await vi.advanceTimersByTimeAsync(100);
      await rejection;
      expect(combinedSignal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not abort a request that completes before the translation budget", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    let combinedSignal!: AbortSignal;
    try {
      const operation = withTranslationBudgetSignal(1_000, new AbortController().signal, async (signal) => {
        combinedSignal = signal;
        return "translated";
      });
      await expect(operation).resolves.toBe("translated");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(combinedSignal.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
