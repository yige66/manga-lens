import { afterEach, describe, expect, it, vi } from "vitest";
import { ImageScanner } from "../src/content/scanner.js";
import { DEFAULT_SETTINGS } from "../src/shared/contracts.js";
import { normalizeEnabled } from "../src/shared/validation.js";

type FakeImage = HTMLImageElement & { connected: boolean };

function image(src: string, options: Partial<{ complete: boolean; naturalWidth: number; naturalHeight: number; top: number }> = {}): FakeImage {
  const listeners = new Map<string, Array<() => void>>();
  const value = {
    tagName: "IMG",
    src,
    currentSrc: src,
    complete: options.complete ?? true,
    naturalWidth: options.naturalWidth ?? 850,
    naturalHeight: options.naturalHeight ?? 1200,
    hidden: false,
    isConnected: true,
    connected: true,
    dataset: {},
    ownerDocument: undefined,
    closest: () => null,
    addEventListener: (type: string, callback: () => void) => { listeners.set(type, [...(listeners.get(type) ?? []), callback]); },
    dispatchEvent: (event: Event) => { for (const callback of listeners.get(event.type) ?? []) callback(); return true; },
    getBoundingClientRect: () => ({ left: 0, top: options.top ?? 0, width: 850, height: 1200, right: 850, bottom: (options.top ?? 0) + 1200, x: 0, y: options.top ?? 0, toJSON: () => ({}) })
  } as unknown as FakeImage;
  return value;
}

function harness(images: FakeImage[]) {
  const documentElement = { dataset: {} } as HTMLElement;
  const doc = {
    images,
    documentElement,
    elementFromPoint: () => null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn()
  } as unknown as Document;
  for (const current of images) (current as unknown as { ownerDocument: Document }).ownerDocument = doc;
  const callbacks: Array<() => void> = [];
  class Observer {
    observe = vi.fn();
    disconnect = vi.fn();
    constructor(callback: () => void) { callbacks.push(callback); }
  }
  const win = {
    requestAnimationFrame: (callback: FrameRequestCallback) => { queueMicrotask(() => callback(0)); return 1; },
    cancelAnimationFrame: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    visualViewport: undefined,
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" })
  } as unknown as Window;
  return { doc, win, callbacks, Observer, settings: { enabled: true } };
}

describe("image translation switch", () => {
  it("defaults image translation to off", () => {
    expect(DEFAULT_SETTINGS.enabled).toBe(false);
  });

  it("requires explicit true to enable image translation", () => {
    expect(normalizeEnabled(undefined)).toBe(false);
    expect(normalizeEnabled("true")).toBe(false);
    expect(normalizeEnabled(true)).toBe(true);
  });

  async function loadContent(stored: Record<string, unknown>) {
    vi.useFakeTimers();
    const { doc, win, Observer, callbacks } = harness([image("page.png")]);
    const listener = vi.fn(), append = vi.fn();
    const changed = vi.fn(), remove = vi.fn();
    const createElement = vi.fn((tag: string) => ({
      style: {}, setAttribute: vi.fn(), attachShadow: () => ({ append }),
      append: vi.fn(), addEventListener: vi.fn(), remove, tag
    }));
    Object.assign(doc.documentElement, { append: vi.fn() });
    vi.stubGlobal("document", Object.assign(doc, { createElement, getSelection: () => null }));
    vi.stubGlobal("window", Object.assign(win, { top: winForCreateEntry(), postMessage: vi.fn(), setTimeout }));
    vi.stubGlobal("MutationObserver", Observer);
    vi.stubGlobal("chrome", {
      storage: { local: { get: async () => stored }, onChanged: { addListener: changed } },
      runtime: { onMessage: { addListener: listener } }
    });
    await import("../src/content/index.js");
    const toggle = (enabled: boolean, key = "enabled") => changed.mock.calls[0][0]({ [key]: { newValue: enabled } }, "local");
    const imageLayer = append.mock.calls[0][1];
    return { doc, callbacks, createElement, imageLayer, remove, toggle, listener, append };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  async function loadButton() {
    await mockText();
    const { ImageScanner } = await import("../src/content/scanner.js");
    const { AutoTranslateQueue } = await import("../src/content/auto-translate-queue.js");
    const { OverlayHost } = await import("../src/content/overlay-host.js");
    const entries = vi.spyOn(ImageScanner.prototype, "getEntries");
    const request = vi.spyOn(AutoTranslateQueue.prototype, "request").mockResolvedValue(undefined);
    const visibility = vi.spyOn(OverlayHost.prototype, "setTranslationVisible");
    const fixture = await loadContent({ enabled: true, autoTranslate: false });
    await vi.advanceTimersByTimeAsync(1);
    const entry = entries.mock.results.find((result) => result.type === "return" && result.value.length)?.value[0];
    expect(entry).toBeDefined();
    const button = fixture.createElement.mock.results.find((result) => result.value.tag === "button")!.value;
    const click = button.addEventListener.mock.calls.find(([type]: [string]) => type === "click")![1] as () => void;
    return { entry, button, click, request, visibility };
  }

  async function mockText() {
    const local = await import("../src/content/preflight.js");
    return vi.spyOn(local, "recognizeImage").mockResolvedValue([
      { rect: { x: 2, y: 2, w: 85, h: 21 }, confidence: 95, sourceText: "HELLO!" }
    ]);
  }

  it("ignores a late OCR result after a reader has recycled the same image", async () => {
    let finish!: (value: import("../src/detect/recognition.js").RecognizedRegion[]) => void;
    const local = await mockText();
    local.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue([]);
    const { doc, callbacks, createElement } = await loadContent({ enabled: true, autoTranslate: false });
    Object.assign(doc.images[0], { currentSrc: "blank.png", src: "blank.png" });
    callbacks[0]();
    await vi.advanceTimersByTimeAsync(1);
    finish([{ rect: { x: 30, y: 15, w: 20, h: 20 }, confidence: 95, sourceText: "GO!" }]);
    await vi.advanceTimersByTimeAsync(1);
    expect(local).toHaveBeenCalledTimes(2);
    expect(createElement).not.toHaveBeenCalledWith("button");
  });

  it("hides a ready translation on button click and labels the button 译", async () => {
    const { entry, button, click, request, visibility } = await loadButton();
    entry.state.phase = "ready";
    entry.state.showingTranslation = true;
    click();
    expect(visibility.mock.calls).toEqual([[entry.state.pageId, false]]);
    expect(entry.state.showingTranslation).toBe(false);
    expect(button.textContent).toBe("译");
    expect(request).not.toHaveBeenCalled();
  });

  it("round trips a ready translation with two button clicks", async () => {
    const { entry, button, click, request, visibility } = await loadButton();
    entry.state.phase = "ready";
    entry.state.showingTranslation = true;
    click();
    expect(button.textContent).toBe("译");
    click();
    expect(visibility.mock.calls).toEqual([[entry.state.pageId, false], [entry.state.pageId, true]]);
    expect(entry.state.showingTranslation).toBe(true);
    expect(button.textContent).toBe("原文");
    expect(request).not.toHaveBeenCalled();
  });

  it("keeps both toggle labels inset from the right edge on a narrow reader", async () => {
    const { entry, button, click } = await loadButton();
    Object.assign(window, { innerWidth: 360 });
    entry.state.phase = "ready";
    entry.state.showingTranslation = false;
    click();
    expect(button.textContent).toBe("原文");
    expect(button.style.right).toBe("6px");
    entry.element.getBoundingClientRect = () => ({ left: 0, right: 300, top: 20, bottom: 420, width: 300, height: 400 });
    click();
    expect(button.textContent).toBe("译");
    expect(button.style.right).toBe("66px");
    expect(button.style.top).toBe("26px");
  });

  it("requests translation when the image button is clicked while idle", async () => {
    const { entry, click, request, visibility } = await loadButton();
    expect(entry.state.phase).toBe("idle");
    click();
    expect(request.mock.calls).toEqual([[entry]]);
    expect(visibility).not.toHaveBeenCalled();
  });

  it("ignores a second activation while busy without taking keyboard focus away", async () => {
    const { entry, button, click, request } = await loadButton();
    const { OverlayHost } = await import("../src/content/overlay-host.js");
    const host = new OverlayHost();
    for (const phase of ["detecting", "translating", "rendering"]) {
      entry.state.phase = entry.phase = phase;
      host.updateButton(button, entry);
      expect(button.disabled).toBe(false);
      expect(button.ariaDisabled).toBe("true");
      click();
    }
    expect(request).not.toHaveBeenCalled();
    entry.state.phase = entry.phase = "failed";
    host.updateButton(button, entry);
    click();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("does not start scanning, register images or mount a pill or overlay with empty storage", async () => {
    const { doc, callbacks, createElement } = await loadContent({});
    expect(callbacks).toHaveLength(0);
    expect(doc.documentElement.dataset.mlScan).toBeUndefined();
    expect(doc.documentElement.append).not.toHaveBeenCalled();
    expect(createElement).not.toHaveBeenCalledWith("button");
  });

  it.each(["bridge", "openai"])("never mounts a translation button before or after an empty detection (%s)", async provider => {
    const pixels = await import("../src/content/image-pixels.js");
    const detector = await import("../src/content/detect-runner.js");
    const imageData = { data: new Uint8ClampedArray(400).fill(220), width: 10, height: 10 } as ImageData;
    vi.spyOn(pixels, "readImage").mockResolvedValue({ imageData, source: "canvas" });
    vi.spyOn(detector, "detectBlocksWithFallback").mockResolvedValue({ blocks: [], ms: 1, scale: 1 });
    const { createElement } = await loadContent({ enabled: true, autoTranslate: false, provider });
    expect(createElement).not.toHaveBeenCalledWith("button");
    await vi.advanceTimersByTimeAsync(1);
    expect(createElement).not.toHaveBeenCalledWith("button");
  });

  it("shows the selection card while image translation is off", async () => {
    const { listener, append, doc, imageLayer } = await loadContent({ enabled: false });
    listener.mock.calls[0][0]({ type: "ML_SHOW_TEXT_TRANSLATION", text: "Hi", translation: "Hello" });
    const card = append.mock.calls.find(([node]) => node.className === "ml-text-translation")?.[0];
    expect(card.append).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ textContent: "Hello" }), expect.anything());
    expect(doc.documentElement.append).toHaveBeenCalledOnce();
    expect(imageLayer.hidden).toBe(true);
    expect(doc.documentElement.dataset.mlScan).toBeUndefined();
  });

  it("ignores old source-language settings while keeping the selected target", async () => {
    const { ImageScanner } = await import("../src/content/scanner.js");
    const apply = vi.spyOn(ImageScanner.prototype, "setSettings");
    const { toggle } = await loadContent({ enabled: false, sourceLang: "en", targetLang: "ja" });
    expect(apply.mock.lastCall?.[0]).toMatchObject({ sourceLang: "auto", targetLang: "ja" });
    toggle(false, "sourceLang");
    expect(apply.mock.lastCall?.[0]).toMatchObject({ sourceLang: "auto", targetLang: "ja" });
  });

  it.each(["enabled", "imageTranslationEnabled"])("clears completed image and document coverage when %s is disabled", async key => {
    await mockText();
    const { doc, toggle } = await loadContent({ enabled: true, autoTranslate: false, pageVisionFallback: false });
    await vi.advanceTimersByTimeAsync(1);
    for (const node of [doc.images[0], doc.documentElement]) {
      node.removeAttribute = name => { if (name === "data-ml-coverage") delete node.dataset.mlCoverage; };
    }
    doc.images[0].dataset.mlCoverage = doc.documentElement.dataset.mlCoverage = '{"translated":1}';
    toggle(false, key);
    expect(doc.images[0].dataset.mlCoverage).toBeUndefined();
    expect(doc.documentElement.dataset.mlCoverage).toBeUndefined();
  });

  it("honors stored off before the first sweep and hides the image layer and pill on a live change", async () => {
    await mockText();
    const { doc, createElement, toggle, imageLayer, remove } = await loadContent({ enabled: false, autoTranslate: false });
    expect(doc.documentElement.dataset.mlScan).toBeUndefined();
    expect(createElement).not.toHaveBeenCalledWith("button");
    toggle(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(createElement).toHaveBeenCalledWith("button");
    toggle(false);
    expect(imageLayer.hidden).toBe(true);
    expect(remove).toHaveBeenCalledOnce();
    toggle(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(imageLayer.hidden).toBe(false);
    expect(createElement.mock.calls.filter(([tag]) => tag === "button")).toHaveLength(2);
  });
});

describe("image scanner registration", () => {
  it("clears visible entries while paused and rescans on resume", async () => {
    const fixture = harness([image("page.png")]);
    vi.stubGlobal("MutationObserver", fixture.Observer);
    vi.stubGlobal("window", { top: winForCreateEntry() });
    const shown = vi.fn();
    const scanner = new ImageScanner({ ...fixture, onChanged: shown });
    try {
      expect(scanner.getSettings().enabled).toBe(true);
      scanner.start();
      const count = scanner.scannerSweeps;
      scanner.setSettings({ enabled: false });
      scanner.scan();
      await Promise.resolve();
      expect(scanner.scannerSweeps).toBe(count);
      expect(scanner.getEntries()).toHaveLength(0);
      expect(shown).toHaveBeenLastCalledWith([], []);
      scanner.setSettings({ enabled: true });
      await Promise.resolve();
      expect(scanner.getEntries()).toHaveLength(1);
    } finally {
      scanner.stop();
      vi.unstubAllGlobals();
    }
  });

  it("sweeps already-loaded manga images during start", () => {
    const images = [image("brand.png"), image("0222-004.png"), image("0222-005.png")];
    const fixture = harness(images);
    vi.stubGlobal("MutationObserver", fixture.Observer);
    vi.stubGlobal("window", { top: winForCreateEntry() });
    const scanner = new ImageScanner(fixture);

    scanner.start();

    expect(scanner.getEntries()).toHaveLength(3);
    expect(scanner.getEntries().map((entry) => entry.state.imageUrl)).toEqual(images.map((current) => current.src));
    scanner.stop();
    vi.unstubAllGlobals();
  });

  it("rescans images added after startup through MutationObserver", async () => {
    const images = [image("0222-004.png")];
    const fixture = harness(images);
    vi.stubGlobal("MutationObserver", fixture.Observer);
    vi.stubGlobal("window", { top: winForCreateEntry() });
    const scanner = new ImageScanner(fixture);
    scanner.start();
    const added = image("0222-005.png");
    (added as unknown as { ownerDocument: Document }).ownerDocument = fixture.doc;
    images.push(added);
    fixture.callbacks[0]?.();
    await Promise.resolve();

    expect(scanner.getEntries()).toHaveLength(2);
    scanner.stop();
    vi.unstubAllGlobals();
  });

  it("registers complete images outside the viewport during the initial sweep", () => {
    const images = [image("brand.png"), image("0224-001.png", { top: -1400 }), image("0224-002.png", { top: 2400 }), image("0224-003.png", { top: 4800 }), image("0224-004.png", { top: 7200 })];
    const fixture = harness(images);
    vi.stubGlobal("MutationObserver", fixture.Observer);
    vi.stubGlobal("window", { top: winForCreateEntry() });
    const scanner = new ImageScanner(fixture);

    scanner.start();

    expect(scanner.getEntries()).toHaveLength(5);
    expect(scanner.scannerMissed).toBe(0);
    scanner.stop();
    vi.unstubAllGlobals();
  });

  it("does not create duplicate pages when the same source is swept repeatedly", async () => {
    const first = image("0224-001.png");
    const duplicate = image("0224-001.png");
    const images = [first];
    const fixture = harness(images);
    vi.stubGlobal("MutationObserver", fixture.Observer);
    vi.stubGlobal("window", { top: winForCreateEntry() });
    const scanner = new ImageScanner(fixture);
    scanner.start();
    images.push(duplicate);
    fixture.callbacks[0]?.();
    await Promise.resolve();
    scanner.scan();

    expect(scanner.getEntries()).toHaveLength(1);
    expect(scanner.scannerMissed).toBe(0);
    scanner.stop();
    vi.unstubAllGlobals();
  });

  it("reports unloaded images as missed until their load event registers them", async () => {
    vi.useFakeTimers();
    const lazy = image("0224-lazy.png", { complete: false, naturalWidth: 0, naturalHeight: 0 });
    const images = [lazy];
    const fixture = harness(images);
    vi.stubGlobal("MutationObserver", fixture.Observer);
    vi.stubGlobal("window", { top: winForCreateEntry() });
    const scanner = new ImageScanner(fixture);
    scanner.start();
    expect(scanner.scannerMissed).toBe(1);

    const loaded = lazy as unknown as { complete: boolean; naturalWidth: number; naturalHeight: number };
    loaded.complete = true;
    loaded.naturalWidth = 850;
    loaded.naturalHeight = 1200;
    lazy.dispatchEvent(new Event("load"));
    await vi.runOnlyPendingTimersAsync();

    expect(scanner.getEntries()).toHaveLength(1);
    expect(scanner.scannerMissed).toBe(0);
    scanner.stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("registers an image that finishes loading after the initial scan", async () => {
    const lazy = image("0224-late.png", { complete: false, naturalWidth: 0, naturalHeight: 0 });
    const fixture = harness([lazy]);
    vi.stubGlobal("MutationObserver", fixture.Observer);
    vi.stubGlobal("window", { top: winForCreateEntry() });
    const scanner = new ImageScanner(fixture);
    scanner.start();

    const loaded = lazy as unknown as { complete: boolean; naturalWidth: number; naturalHeight: number };
    loaded.complete = true;
    loaded.naturalWidth = 850;
    loaded.naturalHeight = 1200;
    lazy.dispatchEvent(new Event("load"));
    await Promise.resolve();

    expect(scanner.getEntries().map((entry) => entry.state.imageUrl)).toEqual(["0224-late.png"]);
    scanner.stop();
    vi.unstubAllGlobals();
  });

  it("registers one URL once across duplicate load events and scans", async () => {
    const first = image("0224-duplicate.png", { complete: false, naturalWidth: 0, naturalHeight: 0 });
    const second = image("0224-duplicate.png", { complete: false, naturalWidth: 0, naturalHeight: 0 });
    const images = [first, second];
    const fixture = harness(images);
    vi.stubGlobal("MutationObserver", fixture.Observer);
    vi.stubGlobal("window", { top: winForCreateEntry() });
    const scanner = new ImageScanner(fixture);
    scanner.start();

    for (const [current, width, height] of [[first, 850, 1200], [second, 900, 1300]] as const) {
      const loaded = current as unknown as { complete: boolean; naturalWidth: number; naturalHeight: number };
      loaded.complete = true;
      loaded.naturalWidth = width;
      loaded.naturalHeight = height;
      current.dispatchEvent(new Event("load"));
    }
    scanner.scan();
    scanner.scan();
    await Promise.resolve();

    expect(scanner.getEntries()).toHaveLength(1);
    expect(scanner.getEntries()[0]?.state.imageUrl).toBe("0224-duplicate.png");
    scanner.stop();
    vi.unstubAllGlobals();
  });

  it("captures loads for unseen nodes immediately and ignores query variants", () => {
    const images = [image("brand.png")];
    const fixture = harness(images);
    vi.stubGlobal("MutationObserver", fixture.Observer);
    vi.stubGlobal("window", { top: winForCreateEntry() });
    const scanner = new ImageScanner(fixture);
    scanner.start();
    const listeners = vi.mocked(fixture.doc.addEventListener).mock.calls;
    const load = listeners.find(([type, , capture]) => type === "load" && capture === true)?.[1] as EventListener;
    const late = image("0224-001.png?v=1", { naturalWidth: 0 });
    images.push(late);
    Object.assign(late, { naturalWidth: 784 });
    load({ target: late } as unknown as Event);
    expect(scanner.entries.has(late)).toBe(true);
    const copy = image("0224-001.png?v=2");
    images.push(copy);
    load({ target: copy } as unknown as Event);
    expect(scanner.getEntries()).toHaveLength(2);
    scanner.stop();
    vi.unstubAllGlobals();
  });

  it("enumerates again on DOMContentLoaded", () => {
    const images: FakeImage[] = [];
    const fixture = harness(images);
    vi.stubGlobal("MutationObserver", fixture.Observer);
    vi.stubGlobal("window", { top: winForCreateEntry() });
    const scanner = new ImageScanner(fixture);
    scanner.start();
    images.push(image("0224-001.jpg"));
    const ready = vi.mocked(fixture.doc.addEventListener).mock.calls.find(([type]) => type === "DOMContentLoaded")?.[1] as EventListener;
    ready(new Event("DOMContentLoaded"));
    expect(scanner.getEntries()).toHaveLength(1);
    scanner.stop();
    vi.unstubAllGlobals();
  });

  it("polls after a loaded-only start and registers silent width changes every second", async () => {
    vi.useFakeTimers();
    const images = [image("brand.png")];
    const fixture = harness(images);
    vi.stubGlobal("MutationObserver", fixture.Observer);
    vi.stubGlobal("window", { top: winForCreateEntry() });
    const scanner = new ImageScanner(fixture);
    scanner.start();
    await Promise.resolve();
    const pages = Array.from({ length: 10 }, (_, i) => image(`0224-${i}.webp?q=1`, { complete: false, naturalWidth: 0 }));
    images.push(...pages);
    await vi.advanceTimersByTimeAsync(1000);
    for (const page of pages) Object.assign(page, { naturalWidth: 784, hidden: true });
    await vi.advanceTimersByTimeAsync(999);
    expect(scanner.getEntries()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(scanner.getEntries()).toHaveLength(11);
    expect(JSON.parse(fixture.doc.documentElement.dataset.mlScan!)).toEqual({
      sweeps: scanner.scannerSweeps, imagesSeen: 11, loadedSeen: 11, registered: 11
    });
    scanner.stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("stops polling after sixty attempts even if another scan runs", async () => {
    vi.useFakeTimers();
    const lazy = image("0224-never-loads.png", { complete: false, naturalWidth: 0, naturalHeight: 0 });
    const fixture = harness([lazy]);
    vi.stubGlobal("MutationObserver", fixture.Observer);
    vi.stubGlobal("window", { top: winForCreateEntry() });
    const scanner = new ImageScanner(fixture);
    scanner.start();

    await vi.advanceTimersByTimeAsync(1000 * 60);
    const sweepsAtCap = scanner.scannerSweeps;
    expect(sweepsAtCap).toBe(62);
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(1500);
    expect(scanner.scannerSweeps).toBe(sweepsAtCap);
    scanner.scan();
    expect(vi.getTimerCount()).toBe(0);
    scanner.stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("sweeps the full DOM after a mutation instead of waiting for visibility", async () => {
    const images = [image("0224-001.png", { top: 3000 })];
    const fixture = harness(images);
    vi.stubGlobal("MutationObserver", fixture.Observer);
    vi.stubGlobal("window", { top: winForCreateEntry() });
    const scanner = new ImageScanner(fixture);
    scanner.start();
    const added = image("0224-002.png", { top: 5000 });
    (added as unknown as { ownerDocument: Document }).ownerDocument = fixture.doc;
    images.push(added);
    fixture.callbacks[0]?.();
    await Promise.resolve();

    expect(scanner.getEntries().map((entry) => entry.state.imageUrl)).toEqual(["0224-001.png", "0224-002.png"]);
    expect(scanner.scannerSweeps).toBeGreaterThanOrEqual(2);
    scanner.stop();
    vi.unstubAllGlobals();
  });
});

function winForCreateEntry(): Window {
  return { top: undefined } as unknown as Window;
}
