import { describe, expect, it } from "vitest";
import { imageSourceIdentity, markEntryStale, refreshEntry, sourceIdentityKey, type ImageEntry } from "../src/content/image-entry.js";
import { DEFAULT_SETTINGS } from "../src/shared/contracts.js";

describe("image entry identity", () => {
  it("changes when URL or natural dimensions change", () => {
    const image = { currentSrc: "https://example.test/a.png", src: "https://example.test/a.png", naturalWidth: 100, naturalHeight: 200, dataset: {} } as { currentSrc: string; src: string; naturalWidth: number; naturalHeight: number; dataset: DOMStringMap };
    const first = imageSourceIdentity(image as unknown as HTMLImageElement, "hash-a");
    image.currentSrc = "https://example.test/b.png";
    const second = imageSourceIdentity(image as unknown as HTMLImageElement, "hash-a");
    expect(sourceIdentityKey(first)).not.toBe(sourceIdentityKey(second));
    image.naturalWidth = 120;
    const third = imageSourceIdentity(image as unknown as HTMLImageElement, "hash-a");
    expect(sourceIdentityKey(second)).not.toBe(sourceIdentityKey(third));
  });

  it("marks an old entry stale and increments generation", () => {
    const entry = { generation: 0, phase: "idle", state: { phase: "idle", generation: 0, errors: [], updatedAt: 0 } } as unknown as ImageEntry;
    markEntryStale(entry, "reload");
    expect(entry.phase).toBe("stale");
    expect(entry.generation).toBe(1);
    expect(entry.state.errors).toContain("reload");
  });
  it("resets a detached element to an idle retry state", () => {
    const image = {
      currentSrc: "https://example.test/a.png",
      src: "https://example.test/a.png",
      naturalWidth: 100,
      naturalHeight: 200,
      dataset: {},
      isConnected: false
    } as unknown as HTMLImageElement;
    const entry = {
      element: image,
      sourceIdentity: imageSourceIdentity(image, "hash-a"),
      generation: 2,
      phase: "detecting",
      state: { phase: "detecting", generation: 2, errors: [], updatedAt: 0 }
    } as unknown as ImageEntry;

    expect(refreshEntry(entry, DEFAULT_SETTINGS)).toBe(true);
    expect(entry.phase).toBe("idle");
    expect(entry.state.phase).toBe("idle");
    expect(entry.state.errors.at(-1)).toContain("STALE_ELEMENT");
  });
});
