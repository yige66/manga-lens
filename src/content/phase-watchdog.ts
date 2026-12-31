import { PhaseTimeoutError, phaseTimeoutMs } from "./phase.js";
import { markEntryFailed, type ImageEntry, type ProcessingPhase } from "./image-entry.js";

export const PHASE_WATCHDOG_INTERVAL_MS = 250;
export const PHASE_WATCHDOG_GRACE_MS = 2_000;

export type CancelTranslationRequest = (requestId: string) => void;
export type PhaseWatchdogEntries = () => readonly ImageEntry[];
export type PhaseWatchdogTimeout = (entry: ImageEntry) => void;
export type PhaseWatchdogTick = (entry: ImageEntry) => void;

function markTranslationDeadlineBreached(entry: ImageEntry): void {
  entry.state.deadlineBreaches = (entry.state.deadlineBreaches ?? 0) + 1;
  if ((entry.state.entries?.length ?? 0) > 0) {
    entry.phaseWatchdog = undefined;
    entry.phase = "ready";
    entry.state.phase = "ready";
    entry.state.warning = [entry.state.warning, "partial-coverage-timeout"].filter(Boolean).join("; ");
    entry.state.errors = [];
    entry.state.showingTranslation = true;
    entry.state.updatedAt = Date.now();
    return;
  }
  markEntryFailed(entry, "TRANSLATE_TIMEOUT");
}

function updateWatchdogDiagnostics(entry: ImageEntry, watchdog: ImageEntry["phaseWatchdog"], now = Date.now()): void {
  if (!watchdog) return;
  entry.state.watchdogPhase = watchdog.phase;
  entry.state.watchdogStartedAt = watchdog.startedAt;
  entry.state.watchdogDeadline = watchdog.deadline;
  entry.state.watchdogAgeMs = Math.max(0, now - watchdog.startedAt);
  entry.state.watchdogTickCount = entry.state.watchdogTicks ?? 0;
}

export function beginPhaseWatchdog(entry: ImageEntry, phase: ProcessingPhase, timeoutMs: number, startedAt = Date.now(), requestId?: string, onTimeout?: () => void): void {
  const boundedTimeout = Math.max(0, timeoutMs);
  if (phase === "translating") {
    entry.state.translationStartedAt ??= startedAt;
    entry.state.translationDeadline ??= startedAt + boundedTimeout;
  }
  entry.state.watchdogAgeMs = 0;
  entry.state.watchdogTicks = 0;
  entry.state.watchdogTickCount = 0;
  entry.phaseWatchdog = {
    phase,
    startedAt,
    deadline: phase === "translating" ? (entry.state.translationDeadline ?? startedAt + boundedTimeout) : startedAt + boundedTimeout,
    timeoutMs: boundedTimeout,
    generation: entry.generation,
    requestId,
    onTimeout
  };
  updateWatchdogDiagnostics(entry, entry.phaseWatchdog, startedAt);
}

export function enterPhase(entry: ImageEntry, phase: ProcessingPhase, timeoutMs: number, startedAt = Date.now(), requestId?: string): void {
  if (phase === "translating") {
    const translationStartedAt = entry.state.translationStartedAt ?? startedAt;
    const translationDeadline = entry.state.translationDeadline ?? (translationStartedAt + Math.max(0, timeoutMs));
    entry.state.translationStartedAt = translationStartedAt;
    entry.state.translationDeadline = translationDeadline;
    entry.state.phaseReentries = (entry.state.phaseReentries ?? 0) + 1;
    if (entry.state.phaseReentries > 1) {
      const warnings = new Set((entry.state.warning ?? "").split("; ").filter(Boolean));
      warnings.add("budget-reentry");
      entry.state.warning = [...warnings].join("; ");
    }
    startedAt = translationStartedAt;
    timeoutMs = Math.max(0, translationDeadline - translationStartedAt);
  }
  entry.phase = phase;
  entry.state.phase = phase;
  entry.state.updatedAt = startedAt;
  const existing = entry.phaseWatchdog;
  if (existing && existing.generation === entry.generation && existing.phase === phase) {
    if (requestId) existing.requestId = requestId;
    updateWatchdogDiagnostics(entry, existing, startedAt);
    return;
  }
  beginPhaseWatchdog(entry, phase, timeoutMs, startedAt, requestId);
}

export function updatePhaseWatchdogRequest(entry: ImageEntry, requestId: string): void {
  if (entry.phaseWatchdog) entry.phaseWatchdog.requestId = requestId;
}

export function clearPhaseWatchdog(entry: ImageEntry): void {
  entry.phaseWatchdog = undefined;
}

export function withPhaseWatchdog<T>(entry: ImageEntry, phase: ProcessingPhase, operation: (signal: AbortSignal) => T | PromiseLike<T>, timeoutMs = phaseTimeoutMs(phase), requestId?: string): Promise<T> {
  const controller = new AbortController();
  const generation = entry.generation;
  const startedAt = phase === "translating" ? (entry.state.translationStartedAt ?? Date.now()) : Date.now();
  const absoluteDeadline = phase === "translating" ? entry.state.translationDeadline : undefined;
  if (absoluteDeadline !== undefined) timeoutMs = Math.max(0, absoluteDeadline - startedAt);
  const boundedTimeout = Math.max(0, timeoutMs);
  let rejectTimeout!: (reason?: unknown) => void;
  let timedOut = false;
  const timeout = new Promise<never>((_, reject) => { rejectTimeout = reject; });
  const watchdog = entry.phaseWatchdog?.generation === generation && entry.phaseWatchdog.phase === phase
    ? entry.phaseWatchdog
    : (enterPhase(entry, phase, boundedTimeout, startedAt, requestId), entry.phaseWatchdog!);
  const remainingTimeout = Math.max(0, watchdog.deadline - Date.now());
  if (requestId) watchdog.requestId = requestId;
  watchdog.onTimeout = () => {
    if (timedOut) return;
    timedOut = true;
    controller.abort();
    rejectTimeout(new PhaseTimeoutError(phase, watchdog.timeoutMs));
  };
  const heartbeatTimer = setInterval(() => {
    if (timedOut || entry.phaseWatchdog !== watchdog || entry.generation !== generation || entry.phase !== phase) return;
    entry.state.watchdogTicks = (entry.state.watchdogTicks ?? 0) + 1;
    updateWatchdogDiagnostics(entry, watchdog);
  }, PHASE_WATCHDOG_INTERVAL_MS);
  const timeoutTimer = setTimeout(() => {
    if (timedOut) return;
    if (phase === "translating" && absoluteDeadline !== undefined && Date.now() > absoluteDeadline + PHASE_WATCHDOG_GRACE_MS) {
      markTranslationDeadlineBreached(entry);
    } else {
      markEntryFailed(entry, `PHASE_WATCHDOG: ${phase} exceeded ${watchdog.timeoutMs}ms`);
    }
    watchdog.onTimeout?.();
  }, remainingTimeout + PHASE_WATCHDOG_GRACE_MS);
  const work = Promise.resolve().then(() => operation(controller.signal));
  return Promise.race([work, timeout]).finally(() => {
    clearInterval(heartbeatTimer);
    clearTimeout(timeoutTimer);
    if (entry.phaseWatchdog?.generation === generation && entry.phaseWatchdog.phase === phase) clearPhaseWatchdog(entry);
  });
}
export function scanPhaseWatchdogs(entries: readonly ImageEntry[], now = Date.now(), cancelTranslationRequest: CancelTranslationRequest = () => undefined): ImageEntry[] {
  const expired: ImageEntry[] = [];
  for (const entry of entries) {
    const translationDeadline = entry.state.translationDeadline;
    if (entry.phase === "translating" && entry.state.phase === "translating" && translationDeadline !== undefined && now > translationDeadline + PHASE_WATCHDOG_GRACE_MS) {
      const requestId = entry.phaseWatchdog?.requestId;
      const onTimeout = entry.phaseWatchdog?.onTimeout;
      if (requestId) {
        try { cancelTranslationRequest(requestId); } catch { /* cancellation is best effort */ }
      }
      markTranslationDeadlineBreached(entry);
      expired.push(entry);
      try { onTimeout?.(); } catch { /* state transition must survive a rejected waiter */ }
      continue;
    }
    const watchdog = entry.phaseWatchdog;
    if (!watchdog) continue;
    entry.state.watchdogTicks = (entry.state.watchdogTicks ?? 0) + 1;
    updateWatchdogDiagnostics(entry, watchdog, now);
    if (entry.generation !== watchdog.generation || entry.phase !== watchdog.phase || entry.state.phase !== watchdog.phase) {
      clearPhaseWatchdog(entry);
      continue;
    }
    if (now < watchdog.deadline + PHASE_WATCHDOG_GRACE_MS) continue;
    if (watchdog.requestId) {
      try { cancelTranslationRequest(watchdog.requestId); } catch { /* cancellation is best effort */ }
    }
    markEntryFailed(entry, `PHASE_WATCHDOG: ${watchdog.phase} exceeded ${watchdog.timeoutMs}ms`);
    expired.push(entry);
    try { watchdog.onTimeout?.(); } catch { /* state transition must survive a rejected waiter */ }
  }
  return expired;
}

export function startPhaseWatchdog(getEntries: PhaseWatchdogEntries, cancelTranslationRequest: CancelTranslationRequest, onTimeout?: PhaseWatchdogTimeout, intervalMs = PHASE_WATCHDOG_INTERVAL_MS, onTick?: PhaseWatchdogTick): () => void {
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped) return;
    const entries = getEntries();
    const now = Date.now();
    for (const entry of scanPhaseWatchdogs(entries, now, cancelTranslationRequest)) onTimeout?.(entry);
    for (const entry of entries) if (entry.phaseWatchdog) onTick?.(entry);
  }, Math.max(1, intervalMs));
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  };
}
