import { describe, expect, it, vi } from "vitest";
import type { DetectResult, ImageDataLike } from "../src/detect/detect.js";
import { detectBlocksWithFallback } from "../src/content/detect-runner.js";
import type { ImageEntry } from "../src/content/image-entry.js";
import { withEntryFailureBoundary } from "../src/content/phase.js";

const fixture = textFixture();
const blobResult: DetectResult = { blocks: [], scale: 1, ms: 1 };

function textFixture(): ImageDataLike {
  const width = 320;
  const height = 240;
  const data = new Uint8ClampedArray(width * height * 4);
  data.fill(245);
  const rect = (x0: number, y0: number, x1: number, y1: number) => {
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const index = (y * width + x) * 4;
      data[index] = 20;
      data[index + 1] = 20;
      data[index + 2] = 20;
      data[index + 3] = 255;
    }
  };
  for (const y of [40, 84]) for (const x of [70, 92, 114]) rect(x, y, x + 10, y + 20);
  return { data, width, height };
}

function entry(): ImageEntry {
  return {
    element: { isConnected: true } as HTMLImageElement,
    sourceIdentity: { url: "fixture", natural: { width: 320, height: 240 }, contentHash: "fixture" },
    generation: 0,
    phase: "idle",
    settings: {} as ImageEntry["settings"],
    state: { phase: "idle", generation: 0, errors: [], showingTranslation: false } as unknown as ImageEntry["state"]
  };
}

describe("detect runner fallbacks", () => {
  it("keeps the image buffer in the local worker on a JSON-only extension channel", async () => {
    const sendMessage = vi.fn((_message, respond) => respond({ ok: false, error: { code: "INVALID_MESSAGE" } }));
    vi.stubGlobal("chrome", { runtime: { getManifest: () => ({ manifest_version: 3 }), sendMessage } });
    const warn = vi.fn();
    try {
      const result = await detectBlocksWithFallback(fixture, {}, { detectInBlobWorker: async () => blobResult, warn });
      expect(result).toEqual(blobResult);
      expect(sendMessage).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it("does not start a second detection budget after the background timeout", async () => {
    vi.useFakeTimers();
    const blob = vi.fn(async () => blobResult);
    const pending = detectBlocksWithFallback(fixture, { timeoutMs: 25_000 }, {
      sendMessage: async () => new Promise<unknown>(() => undefined),
      detectInBlobWorker: blob
    });
    const rejection = pending.catch((error: unknown) => error);
    try {
      await vi.advanceTimersByTimeAsync(25_000);
      await expect(rejection).resolves.toMatchObject({ code: "DETECT_TIMEOUT" });
      expect(blob).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails retryably when background and blob workers are unavailable", async () => {
    const current = entry();
    const warn = vi.fn();
    const attempt = () => {
      current.phase = "detecting";
      current.state.phase = "detecting";
      return detectBlocksWithFallback(fixture, { timeoutMs: 1000 }, {
        sendMessage: async () => ({ ok: false, error: { code: "DETECT_WORKER_UNAVAILABLE", message: "Worker constructor failed" } }),
        detectInBlobWorker: async () => { throw new Error("blob unavailable"); },
        warn
      });
    };

    await expect(withEntryFailureBoundary(() => current, attempt)).rejects.toMatchObject({ code: "DETECT_UNAVAILABLE" });
    expect(current.phase).toBe("failed");
    expect(current.state.phase).toBe("failed");
    expect(current.state.errors[0]).toContain("DETECT_UNAVAILABLE");
    expect(warn).toHaveBeenCalledWith("DETECT_WORKER_FALLBACK", expect.objectContaining({ route: "unavailable" }));
  });
  it("uses the blob worker when the background worker is unavailable", async () => {
    const warn = vi.fn();
    await expect(detectBlocksWithFallback(fixture, { timeoutMs: 1000 }, {
      sendMessage: async () => { throw new Error("background unavailable"); },
      detectInBlobWorker: async () => blobResult,
      warn
    })).resolves.toEqual(blobResult);
    expect(warn).toHaveBeenCalledWith("DETECT_WORKER_FALLBACK", expect.objectContaining({ route: "blob-worker" }));
  });

  it("keeps DETECT_TIMEOUT from the background and leaves the entry retryable", async () => {
    const current = entry();
    const attempt = () => {
      current.phase = "detecting";
      current.state.phase = "detecting";
      return detectBlocksWithFallback(fixture, { timeoutMs: 10 }, {
        sendMessage: async () => ({ ok: false, error: { code: "DETECT_TIMEOUT", message: "DETECT_TIMEOUT: detection exceeded 10ms" } })
      }).then((detected) => {
        current.phase = "ready";
        current.state.phase = "ready";
        return detected;
      });
    };

    await expect(withEntryFailureBoundary(() => current, attempt)).rejects.toMatchObject({ code: "DETECT_TIMEOUT" });
    expect(current.phase).toBe("failed");
    expect(current.state.errors[0]).toContain("DETECT_TIMEOUT");
  });

  it("reports worker unavailability instead of entering a synchronous fallback", async () => {
    const warn = vi.fn();
    await expect(detectBlocksWithFallback(fixture, { timeoutMs: 0 }, {
      sendMessage: async () => { throw new Error("background unavailable"); },
      detectInBlobWorker: async () => { throw new Error("blob unavailable"); },
      warn
    })).rejects.toMatchObject({ code: "DETECT_UNAVAILABLE" });
  });
});
