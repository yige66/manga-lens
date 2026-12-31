import { describe, expect, it } from "vitest";
import type { DetectResult, ImageDataLike } from "../src/detect/detect.js";
import { detectBlocksInWorker, type DetectWorkerLike } from "../src/content/detect-worker-client.js";
import type { ImageEntry } from "../src/content/image-entry.js";
import { withEntryFailureBoundary } from "../src/content/phase.js";

const fixture: ImageDataLike = { data: new Uint8ClampedArray([255, 255, 255, 255]), width: 1, height: 1 };
const result: DetectResult = { blocks: [], scale: 1, ms: 0 };

type WorkerResponse = { ok: true; result: DetectResult } | { ok: false; error: { code?: string; message: string } };

class StubWorker implements DetectWorkerLike {
  onmessage: ((event: MessageEvent<WorkerResponse>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  terminated = false;

  constructor(private readonly respond: (worker: StubWorker) => void) {}

  postMessage(): void { this.respond(this); }
  terminate(): void { this.terminated = true; }
}

function entry(): ImageEntry {
  return {
    element: { isConnected: true } as HTMLImageElement,
    sourceIdentity: { url: "fixture", natural: { width: 1, height: 1 }, contentHash: "fixture" },
    generation: 0,
    phase: "idle",
    settings: {} as ImageEntry["settings"],
    state: { phase: "idle", generation: 0, errors: [], showingTranslation: false } as unknown as ImageEntry["state"]
  };
}

describe("detect worker boundary", () => {
  it("fails the entry with DETECT_TIMEOUT and retries on the next attempt", async () => {
    const current = entry();
    let attempts = 0;
    let firstWorker: StubWorker | undefined;

    const attempt = () => {
      current.phase = "detecting";
      current.state.phase = "detecting";
      return detectBlocksInWorker(fixture, { timeoutMs: 10 }, () => {
        attempts += 1;
        if (attempts === 1) {
          firstWorker = new StubWorker(() => undefined);
          return firstWorker;
        }
        return new StubWorker((worker) => {
          queueMicrotask(() => worker.onmessage?.({ data: { ok: true, result } } as MessageEvent<WorkerResponse>));
        });
      }).then((detected) => {
        current.phase = "ready";
        current.state.phase = "ready";
        current.state.errors = [];
        return detected;
      });
    };

    await expect(withEntryFailureBoundary(() => current, attempt)).rejects.toMatchObject({ code: "DETECT_TIMEOUT" });
    expect(firstWorker?.terminated).toBe(true);
    expect(current.phase).toBe("failed");
    expect(current.state.phase).toBe("failed");
    expect(current.state.errors[0]).toContain("DETECT_TIMEOUT");

    await expect(withEntryFailureBoundary(() => current, attempt)).resolves.toEqual(result);
    expect(attempts).toBe(2);
    expect(current.phase).toBe("ready");
    expect(current.state.phase).toBe("ready");
    expect(current.state.errors).toEqual([]);
  });

  it("preserves the detector error code returned by the worker", async () => {
    const worker = new StubWorker((current) => {
      queueMicrotask(() => current.onmessage?.({ data: { ok: false, error: { code: "DETECT_TIMEOUT", message: "worker budget exhausted" } } } as MessageEvent<WorkerResponse>));
    });

    await expect(detectBlocksInWorker(fixture, { timeoutMs: 100 }, () => worker)).rejects.toMatchObject({ code: "DETECT_TIMEOUT" });
  });
});
