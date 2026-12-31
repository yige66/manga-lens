import { describe, expect, it, vi } from "vitest";
import { AutoTranslateQueue, type AutoTranslateQueueEntry } from "../src/content/auto-translate-queue.js";

function entry(pageId: string, phase: "idle" | "ready" | "failed" = "idle", top = 0): AutoTranslateQueueEntry {
  return {
    state: { pageId, phase, autoQueued: false, autoAttempts: 0, errors: [] },
    element: { getBoundingClientRect: () => ({ top, bottom: top + 100, left: 0, right: 100, width: 100, height: 100 }) }
  } as unknown as AutoTranslateQueueEntry;
}

function queue(translate: (item: AutoTranslateQueueEntry) => Promise<unknown>, enabled = true) {
  return new AutoTranslateQueue({
    win: { innerHeight: 1000 } as unknown as Window,
    isEnabled: () => enabled,
    translate
  });
}

describe("automatic translation queue", () => {
  it("queues registered pages and executes them serially by viewport distance", async () => {
    const order: string[] = [];
    let active = 0;
    let peak = 0;
    const translate = vi.fn(async (item: AutoTranslateQueueEntry) => {
      active++;
      peak = Math.max(peak, active);
      order.push(item.state.pageId);
      await Promise.resolve();
      active--;
    });
    const q = queue(translate);
    const pages = [entry("far", "idle", 4000), entry("near", "idle", 1200), entry("visible", "idle", 100)];
    pages.forEach((page) => q.enqueue(page));
    await q.whenIdle();
    expect(order).toEqual(["visible", "near", "far"]);
    expect(peak).toBe(1);
    expect(translate).toHaveBeenCalledTimes(3);
  });

  it("does not enqueue pages that are already ready", async () => {
    const translate = vi.fn(async () => undefined);
    const q = queue(translate);
    const page = entry("ready", "ready");
    q.enqueue(page);
    await q.whenIdle();
    expect(translate).not.toHaveBeenCalled();
    expect(page.state.autoQueued).toBe(false);
  });

  it("retries one failed attempt and then marks the page as auto-translate-failed", async () => {
    const translate = vi.fn(async () => { throw new Error("provider down"); });
    const q = queue(translate);
    const page = entry("flaky");
    q.enqueue(page);
    await q.whenIdle();
    expect(translate).toHaveBeenCalledTimes(2);
    expect(page.state.autoAttempts).toBe(2);
    expect(page.state.autoQueued).toBe(false);
    expect(page.state.errors).toContain("auto-translate-failed");
  });

  it("does not enqueue pages while auto translation is disabled", async () => {
    const translate = vi.fn(async () => undefined);
    const q = queue(translate, false);
    const page = entry("disabled");
    q.enqueue(page);
    await q.whenIdle();
    expect(translate).not.toHaveBeenCalled();
    expect(q.size).toBe(0);
  });

  it("does not resubmit a whole page after region repairs are exhausted, but allows a manual retry", async () => {
    const translate = vi.fn().mockRejectedValueOnce(Object.assign(new Error("missing source pair"), { retryable: false }))
      .mockResolvedValueOnce(undefined);
    const q = queue(translate);
    const page = entry("missing-pair");
    await q.enqueue(page);
    expect(translate).toHaveBeenCalledTimes(1);
    expect(page.state.phase).toBe("failed");
    expect(page.state.autoQueued).toBe(false);
    await q.request(page);
    expect(translate).toHaveBeenCalledTimes(2);
  });
});
