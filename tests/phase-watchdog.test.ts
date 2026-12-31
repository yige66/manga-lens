import { describe, expect, it, vi } from "vitest";
import { isGenerationCurrent, type ImageEntry } from "../src/content/image-entry.js";
import { startPhaseWatchdog, beginPhaseWatchdog, enterPhase, scanPhaseWatchdogs, withPhaseWatchdog } from "../src/content/phase-watchdog.js";
import { runCoveragePool } from "../src/providers/coverage.js";
import type { CoveragePlan } from "../src/providers/coverage.js";

function entry(phase: ImageEntry["phase"] = "detecting"): ImageEntry {
  return {
    element: { isConnected: true } as HTMLImageElement,
    sourceIdentity: { url: "fixture", natural: { width: 320, height: 240 }, contentHash: "fixture" },
    generation: 0,
    phase,
    settings: {} as ImageEntry["settings"],
    state: { phase, generation: 0, errors: [], showingTranslation: false, updatedAt: 0 } as unknown as ImageEntry["state"]
  };
}

describe("independent phase watchdog", () => {
  it("records a live tick age on the entry state", async () => {
    vi.useFakeTimers();
    const current = entry();
    beginPhaseWatchdog(current, "detecting", 1_000, Date.now());
    const stop = startPhaseWatchdog(() => [current], () => undefined, undefined, 100);
    const observed = current.state as unknown as { watchdogAgeMs?: number; watchdogTicks?: number };
    try {
      await vi.advanceTimersByTimeAsync(100);
      expect(observed.watchdogTicks).toBeGreaterThan(0);
      expect(observed.watchdogAgeMs).toBeGreaterThanOrEqual(100);
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it("publishes watchdog deadline diagnostics and terminalizes a pending detection", async () => {
    vi.useFakeTimers();
    const current = entry();
    const startedAt = Date.now();
    const pending = withPhaseWatchdog(current, "detecting", () => new Promise<never>(() => undefined), 100, "detect-1");
    const rejection = pending.catch((error: unknown) => error);
    try {
      await vi.advanceTimersByTimeAsync(2_100);
      const state = current.state as unknown as {
        watchdogPhase?: string;
        watchdogStartedAt?: number;
        watchdogDeadline?: number;
        watchdogTicks?: number;
        watchdogTickCount?: number;
      };
      expect(await rejection).toMatchObject({ code: "DETECT_TIMEOUT" });
      expect(current.state.phase).toBe("failed");
      expect(state.watchdogPhase).toBe("detecting");
      expect(state.watchdogStartedAt).toBeGreaterThanOrEqual(startedAt);
      expect(state.watchdogDeadline).toBe(state.watchdogStartedAt! + 100);
      expect(state.watchdogTicks).toBeGreaterThan(0);
      expect(state.watchdogTickCount).toBe(state.watchdogTicks);
    } finally {
      vi.useRealTimers();
    }
  });

  it("has an independent terminal timer when the interval is not running", async () => {
    vi.useFakeTimers();
    const current = entry();
    const pending = withPhaseWatchdog(current, "detecting", () => new Promise<never>(() => undefined), 100);
    const rejection = pending.catch((error: unknown) => error);
    try {
      await vi.advanceTimersByTimeAsync(2_100);
      expect(await rejection).toMatchObject({ code: "DETECT_TIMEOUT" });
      expect(current.phase).toBe("failed");
      expect(current.state.phase).toBe("failed");
    } finally {
      vi.useRealTimers();
    }
  });
  it("fails a permanently pending phase from the global interval", async () => {
    vi.useFakeTimers();
    const current = entry();
    const pending = withPhaseWatchdog(current, "detecting", () => new Promise<never>(() => undefined), 100);
    const rejection = pending.catch((error: unknown) => error);
    const stop = startPhaseWatchdog(() => [current], () => undefined);
    try {
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await rejection).toMatchObject({ code: "DETECT_TIMEOUT" });
      expect(current.phase).toBe("failed");
      expect(current.state.phase).toBe("failed");
      expect(current.state.errors).toEqual(["PHASE_WATCHDOG: detecting exceeded 100ms"]);
      expect(current.generation).toBe(1);
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it("does not interrupt an entry that reached ready", () => {
    const current = entry();
    beginPhaseWatchdog(current, "detecting", 100, 1_000);
    current.phase = "ready";
    current.state.phase = "ready";

    scanPhaseWatchdogs([current], 3_101);

    expect(current.phase).toBe("ready");
    expect(current.state.errors).toEqual([]);
    expect(current.generation).toBe(0);
    expect(current.phaseWatchdog).toBeUndefined();
  });

  it("drops a late result after the watchdog invalidates the generation", async () => {
    const current = entry();
    const generation = current.generation;
    let resolveLate!: (value: string) => void;
    const lateResult = new Promise<string>((resolve) => { resolveLate = resolve; });
    const accepted: string[] = [];

    beginPhaseWatchdog(current, "detecting", 100, 1_000);
    scanPhaseWatchdogs([current], 3_101);
    resolveLate("late detection");
    const result = await lateResult;
    if (isGenerationCurrent(current, generation)) accepted.push(result);

    expect(accepted).toEqual([]);
    expect(current.phase).toBe("failed");
  });

  it("cancels the active request without awaiting it", () => {
    const current = entry("translating");
    const cancel = vi.fn();
    beginPhaseWatchdog(current, "translating", 100, 1_000, "request-1");

    scanPhaseWatchdogs([current], 3_101, cancel);

    expect(cancel).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledWith("request-1");
    expect(current.phase).toBe("failed");
  });

  it("fails a never-resolving translation on the absolute deadline during one scan tick", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const current = entry("translating");
    current.state.translationStartedAt = 0;
    current.state.translationDeadline = 1_000;
    const pending = withPhaseWatchdog(current, "translating", () => new Promise<never>(() => undefined), 60_000);
    const rejection = pending.catch((error: unknown) => error);
    current.phaseWatchdog!.deadline = 60_000;

    try {
      await Promise.resolve();
      scanPhaseWatchdogs([current], 3_001);
      expect(current.phase).toBe("failed");
      expect(current.state.errors).toEqual(["TRANSLATE_TIMEOUT"]);
      expect(current.state.deadlineBreaches).toBe(1);
      expect(await rejection).toMatchObject({ code: "TRANSLATE_TIMEOUT" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves translated entries when the translation deadline is breached", () => {
    const current = entry("translating");
    current.state.entries = [{ blockId: 1 } as never];
    current.state.translationStartedAt = 0;
    current.state.translationDeadline = 1_000;
    beginPhaseWatchdog(current, "translating", 1_000, 0);

    scanPhaseWatchdogs([current], 3_001);

    expect(current.phase).toBe("ready");
    expect(current.state.phase).toBe("ready");
    expect(current.state.warning).toContain("partial-coverage-timeout");
    expect(current.state.entries).toHaveLength(1);
  });

  it("fails a translation deadline when no entries were produced", () => {
    const current = entry("translating");
    current.state.translationStartedAt = 0;
    current.state.translationDeadline = 1_000;
    beginPhaseWatchdog(current, "translating", 1_000, 0);

    scanPhaseWatchdogs([current], 3_001);

    expect(current.phase).toBe("failed");
    expect(current.state.errors).toEqual(["TRANSLATE_TIMEOUT"]);
  });

  it("keeps the original deadline when translating work re-enters the watchdog", async () => {
    vi.useFakeTimers();
    const current = entry("translating");
    beginPhaseWatchdog(current, "translating", 1_000, Date.now());
    const originalDeadline = current.phaseWatchdog?.deadline;
    let reenteredDeadline: number | undefined;
    await withPhaseWatchdog(current, "translating", async () => {
      vi.advanceTimersByTime(400);
      enterPhase(current, "translating", 1_000, Date.now());
      reenteredDeadline = current.phaseWatchdog?.deadline;
      return "done";
    }, 1_000);
    expect(current.phaseWatchdog).toBeUndefined();
    expect(reenteredDeadline).toBe(originalDeadline);
    vi.useRealTimers();
  });

  it("records one translation deadline and warns on repeated phase re-entry", () => {
    const current = entry("idle");
    enterPhase(current, "translating", 1_000, 1_000);
    enterPhase(current, "translating", 1_000, 1_100);
    enterPhase(current, "translating", 1_000, 1_200);

    expect(current.state.translationStartedAt).toBe(1_000);
    expect(current.state.translationDeadline).toBe(2_000);
    expect(current.state.phaseReentries).toBe(3);
    expect(current.state.warning).toContain("budget-reentry");
    expect(current.phaseWatchdog?.deadline).toBe(2_000);
  });

  it("stops every queued timeout batch when the absolute deadline closes", async () => {
    const plans = Array.from({ length: 4 }, (_, id) => ({
      coveredBlocks: [], skippedBlocks: [], uncoveredBlocks: [id],
      retryBlocks: [{ ...({ id, rect: { x: 0, y: 0, w: 10, h: 10 }, normalizedBox: [0, 0, 1, 1], orientation: "h", sourceText: "", sourceLines: [], strokeMask: { bounds: { x: 0, y: 0, w: 10, h: 10 }, encoding: "none", threshold: 0, dilationPx: 0 }, foreground: "#000", background: "#fff", confidence: 1, inverted: false, lineCount: 1, manual: false } as const), sourceId: id }]
    })) as unknown as CoveragePlan[];
    let starts = 0;
    let startChecks = 0;
    const poolPromise = runCoveragePool(plans, 2, () => ++startChecks <= 2, async () => {
      starts++;
      return undefined;
    });
    const pool = await poolPromise;
    expect(starts).toBe(2);
    expect(pool.completed).toHaveLength(2);
    expect(pool.skipped).toHaveLength(2);
  });
});
