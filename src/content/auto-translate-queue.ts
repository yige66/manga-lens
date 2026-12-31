export interface AutoTranslateQueueState {
  pageId: string;
  phase: string;
  autoQueued: boolean;
  autoAttempts: number;
  errors: string[];
}

export interface AutoTranslateQueueEntry {
  state: AutoTranslateQueueState;
  element: HTMLImageElement;
}

export interface AutoTranslateQueueOptions {
  win?: Window;
  isEnabled: () => boolean;
  translate: (entry: AutoTranslateQueueEntry) => Promise<unknown>;
  onChanged?: () => void;
}

type Pending = { entry: AutoTranslateQueueEntry; promise: Promise<void>; resolve: () => void };

/** Serial page translation scheduler shared by scanner registration and manual buttons. */
export class AutoTranslateQueue {
  private readonly win: Window;
  private readonly isEnabled: () => boolean;
  private readonly translate: AutoTranslateQueueOptions["translate"];
  private readonly onChanged?: () => void;
  private readonly pending = new Map<string, Pending>();
  private running = false;
  private pumpScheduled = false;
  private idleWaiters: Array<() => void> = [];

  constructor(options: AutoTranslateQueueOptions) {
    this.win = options.win ?? window;
    this.isEnabled = options.isEnabled;
    this.translate = options.translate;
    this.onChanged = options.onChanged;
  }

  get size(): number { return this.pending.size; }

  enqueue(entry: AutoTranslateQueueEntry): Promise<void> {
    if (!this.isEnabled() || entry.state.phase === "ready" || entry.state.phase === "failed" || entry.state.autoQueued) return Promise.resolve();
    const existing = this.pending.get(entry.state.pageId);
    if (existing) return existing.promise;
    entry.state.autoQueued = true;
    let resolvePending!: () => void;
    const promise = new Promise<void>((resolve) => { resolvePending = resolve; });
    this.pending.set(entry.state.pageId, { entry, promise, resolve: resolvePending });
    // Start asynchronously so a registration sweep can enqueue all newly found pages first.
    if (!this.pumpScheduled) {
      this.pumpScheduled = true;
      queueMicrotask(() => { this.pumpScheduled = false; void this.pump(); });
    }
    this.onChanged?.();
    return promise;
  }

  /** Manual clicks share the pending promise, so they never start duplicate work. */
  request(entry: AutoTranslateQueueEntry): Promise<void> {
    const pending = this.pending.get(entry.state.pageId);
    if (pending) return pending.promise;
    if (!this.isEnabled() || entry.state.phase === "failed") return this.translate(entry).then(() => undefined);
    return this.enqueue(entry);
  }

  clear(): void {
    for (const { entry, resolve } of this.pending.values()) { entry.state.autoQueued = false; resolve(); }
    this.pending.clear();
    this.onChanged?.();
    this.resolveIdleWaitersIfIdle();
  }

  whenIdle(): Promise<void> {
    if (!this.running && this.pending.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.isEnabled() && this.pending.size > 0) {
        const next = this.pickNext();
        if (!next) break;
        const pending = this.pending.get(next.state.pageId);
        this.pending.delete(next.state.pageId);
        await this.run(next);
        pending?.resolve();
        this.onChanged?.();
      }
    } finally {
      this.running = false;
      if (!this.isEnabled()) this.clear();
      this.resolveIdleWaitersIfIdle();
    }
  }

  private async run(entry: AutoTranslateQueueEntry): Promise<void> {
    for (let attempt = 1; attempt <= 2; attempt++) {
      entry.state.autoAttempts++;
      try {
        await this.translate(entry);
        entry.state.autoQueued = false;
        return;
      } catch (error) {
        // An exhausted local repair must not trigger another paid whole-page request.
        if (attempt === 2 || (error instanceof Error && "retryable" in error && error.retryable === false)) {
          entry.state.autoQueued = false;
          entry.state.phase = "failed";
          if (typeof (entry as AutoTranslateQueueEntry & { phase?: string }).phase === "string") (entry as AutoTranslateQueueEntry & { phase?: string }).phase = "failed";
          entry.state.errors = [...entry.state.errors.filter((item) => item !== "auto-translate-failed"), "auto-translate-failed"];
          return;
        }
        entry.state.phase = "idle";
        const retryState = entry.state as AutoTranslateQueueState & { translationStartedAt?: number; translationDeadline?: number; phaseReentries?: number };
        delete retryState.translationStartedAt;
        delete retryState.translationDeadline;
        delete retryState.phaseReentries;
        if (typeof (entry as AutoTranslateQueueEntry & { phase?: string }).phase === "string") {
          const imageEntry = entry as AutoTranslateQueueEntry & { phase?: string; generation?: number; state: AutoTranslateQueueState & { generation?: number } };
          imageEntry.phase = "idle";
          if (typeof imageEntry.generation === "number" && typeof imageEntry.state.generation === "number") imageEntry.state.generation = imageEntry.generation;
        }
        entry.state.autoQueued = true;
        entry.state.errors = entry.state.errors.filter((item) => item !== "auto-translate-failed");
      }
    }
  }

  private pickNext(): AutoTranslateQueueEntry | undefined {
    const entries = [...this.pending.values()].map(({ entry }) => entry);
    entries.sort((left, right) => this.priority(left) - this.priority(right));
    return entries[0];
  }

  private priority(entry: AutoTranslateQueueEntry): number {
    const rect = entry.element.getBoundingClientRect();
    const height = Math.max(1, this.win.innerHeight || 1);
    const inView = rect.bottom >= 0 && rect.top <= height;
    const near = rect.bottom >= -2 * height && rect.top <= 3 * height;
    if (inView) return Math.abs((rect.top + rect.bottom) / 2 - height / 2) / height;
    if (near) return 10 + Math.min(Math.abs(rect.top - height / 2), Math.abs(rect.bottom - height / 2)) / height;
    return 100 + Math.abs(rect.top - height / 2) / height;
  }

  private resolveIdleWaitersIfIdle(): void {
    if (this.running || this.pending.size > 0) return;
    const waiters = this.idleWaiters.splice(0);
    waiters.forEach((resolve) => resolve());
  }
}
