import { createImageEntry, markEntryStale, refreshEntry, type ImageEntry } from "./image-entry.js";
import { isImageOccluded } from "./geometry.js";
import { DEFAULT_SETTINGS, type ScannerSettings } from "../shared/contracts.js";

export interface ScannerOptions {
  doc?: Document;
  win?: Window;
  settings?: Partial<ScannerSettings>;
  onChanged?: (entries: ImageEntry[], skipped: Array<{ image: HTMLImageElement; reason: string }>) => void;
}

const RESCAN_INTERVAL_MS = 1_000;
const MAX_RESCAN_ATTEMPTS = 60;

export class ImageScanner {
  readonly doc: Document;
  readonly win: Window;
  readonly entries = new Map<HTMLImageElement, ImageEntry>();
  readonly skipped: Array<{ image: HTMLImageElement; reason: string }> = [];
  scannerSweeps = 0;
  scannerMissed = 0;
  private settings: ScannerSettings;
  private onChanged?: ScannerOptions["onChanged"];
  private mutation?: MutationObserver;
  private resize?: ResizeObserver;
  private rescanTimer?: ReturnType<typeof setInterval>;
  private rescanAttempts = 0;
  private readonly pendingLoads = new WeakSet<HTMLImageElement>();
  private raf = 0;
  private started = false;
  private nextPageIndex = 0;
  private loadHandler = (event: Event) => {
    if ((event.target as Element | null)?.tagName === "IMG") this.scan();
  };
  private readyHandler = () => this.scan();
  private viewportHandler = () => this.scheduleScan();

  constructor(options: ScannerOptions = {}) {
    this.doc = options.doc ?? document;
    this.win = options.win ?? window;
    this.settings = { ...DEFAULT_SETTINGS, ...options.settings };
    this.onChanged = options.onChanged;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.rescanAttempts = 0;
    this.doc.addEventListener("load", this.loadHandler, true);
    this.doc.addEventListener("DOMContentLoaded", this.readyHandler, { once: true });
    this.win.addEventListener("scroll", this.viewportHandler, { passive: true });
    this.win.addEventListener("resize", this.viewportHandler, { passive: true });
    this.win.visualViewport?.addEventListener("resize", this.viewportHandler, { passive: true });
    this.mutation = new MutationObserver(() => this.scheduleScan());
    this.mutation.observe(this.doc.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["src", "srcset", "sizes"] });
    this.resize = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => this.scheduleScan()) : undefined;
    // Register all images that are already loaded before relying on animation-frame scheduling.
    this.scan();
    this.scheduleScan();
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.doc.removeEventListener("load", this.loadHandler, true);
    this.doc.removeEventListener("DOMContentLoaded", this.readyHandler);
    this.win.removeEventListener("scroll", this.viewportHandler);
    this.win.removeEventListener("resize", this.viewportHandler);
    this.win.visualViewport?.removeEventListener("resize", this.viewportHandler);
    this.mutation?.disconnect(); this.resize?.disconnect();
    this.stopRescanPolling();
    if (this.raf) this.win.cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  getSettings(): ScannerSettings { return { ...this.settings }; }
  setSettings(settings: Partial<ScannerSettings>): void {
    this.settings = { ...this.settings, ...settings };
    if (!this.settings.enabled) this.stopRescanPolling();
    this.clearAndRebuild();
  }
  getEntries(): ImageEntry[] { return [...this.entries.values()]; }

  scheduleScan(): void {
    if (!this.started || !this.settings.enabled || this.raf) return;
    this.raf = this.win.requestAnimationFrame(() => { this.raf = 0; this.scan(); });
  }

  scan(): void {
    if (!this.settings.enabled) return;
    this.scannerSweeps++;
    this.skipped.length = 0;
    const images = [...this.doc.images];
    const loadedSeen = images.filter((image) => this.isLoaded(image)).length;
    if (!this.settings.imageTranslationEnabled) {
      this.scannerMissed = 0;
      this.stopRescanPolling();
      this.clearAndNotify();
      this.publishScan(images.length, loadedSeen);
      return;
    }
    const seen = new Set<HTMLImageElement>();
    const registeredKeys = new Set<string>();
    images.forEach((image) => {
      this.watchForImageLoad(image);
      const result = this.evaluate(image);
      if (!result.ok) { this.skipped.push({ image, reason: result.reason }); return; }
      const key = this.registrationKey(image);
      if (registeredKeys.has(key)) return;
      registeredKeys.add(key);
      const previous = this.entries.get(image);
      if (!previous || refreshEntry(previous, this.settings)) {
        delete image.dataset.mlRecognized;
        this.entries.set(image, createImageEntry(image, this.settings, undefined, this.nextPageIndex++));
      }
      seen.add(image);
      this.resize?.observe(image);
    });
    for (const [image, entry] of this.entries) {
      if (!seen.has(image) || !image.isConnected) {
        markEntryStale(entry, "Image left the document");
        this.entries.delete(image);
        this.resize?.unobserve(image);
      }
    }
    this.scannerMissed = images.filter((image) => {
      if (!this.isLoaded(image)) return true;
      return !registeredKeys.has(this.registrationKey(image));
    }).length;
    this.publishScan(images.length, loadedSeen);
    // A fully loaded logo may be the only image present at startup.
    this.ensureRescanPolling();
    this.onChanged?.(this.getEntries(), [...this.skipped]);
  }

  private publishScan(imagesSeen: number, loadedSeen: number): void {
    this.doc.documentElement.dataset.mlScan = JSON.stringify({
      sweeps: this.scannerSweeps, imagesSeen, loadedSeen, registered: this.entries.size
    }).slice(0, 4000);
  }

  private registrationKey(image: HTMLImageElement): string {
    return (image.currentSrc || image.src || "").split("?", 1)[0];
  }

  private watchForImageLoad(image: HTMLImageElement): void {
    if (this.isLoaded(image)) return;
    if (this.pendingLoads.has(image)) return;
    this.pendingLoads.add(image);
    image.addEventListener("load", () => {
      this.pendingLoads.delete(image);
      this.scheduleScan();
    }, { once: true });
  }

  private isLoaded(image: HTMLImageElement): boolean {
    return image.naturalWidth > 0;
  }

  private ensureRescanPolling(): void {
    if (!this.started || this.rescanTimer || this.rescanAttempts >= MAX_RESCAN_ATTEMPTS) return;
    this.rescanTimer = setInterval(() => {
      this.rescanAttempts++;
      if (this.rescanAttempts >= MAX_RESCAN_ATTEMPTS) this.stopRescanPolling();
      this.scan();
    }, RESCAN_INTERVAL_MS);
  }

  private stopRescanPolling(): void {
    if (this.rescanTimer) clearInterval(this.rescanTimer);
    this.rescanTimer = undefined;
  }

  private evaluate(image: HTMLImageElement): { ok: true } | { ok: false; reason: string } {
    if (!this.isLoaded(image)) return { ok: false, reason: "not-loaded" };
    if (image.closest("input, textarea, [contenteditable=\"true\"], [role=\"textbox\"], [data-manga-lens-ignore]")) return { ok: false, reason: "excluded-editor" };
    if (image.naturalWidth > 4096 || image.naturalHeight > 4096 || image.naturalWidth * image.naturalHeight > 16_000_000) return { ok: false, reason: "resource-budget" };
    // Chapter pages can have decoded pixels before the reader lays them out.
    if (/\.(png|jpg|webp)$/i.test(this.registrationKey(image))) return { ok: true };
    if (!image.complete || image.naturalHeight < 1) return { ok: false, reason: "not-loaded" };
    const rect = image.getBoundingClientRect();
    if (rect.width < 80 || rect.height < 40) return { ok: false, reason: "too-small" };
    const style = this.win.getComputedStyle(image);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0 || image.hidden) return { ok: false, reason: "hidden" };
    if (isImageOccluded(image, rect.left + rect.width / 2, rect.top + rect.height / 2, this.doc) && !this.isMangaImage(image)) return { ok: false, reason: "occluded" };
    return { ok: true };
  }

  private isMangaImage(image: HTMLImageElement): boolean {
    return (image.currentSrc || image.src || "").includes("/manga/");
  }

  private clearAndRebuild(): void { for (const entry of this.entries.values()) markEntryStale(entry, "Settings changed"); this.entries.clear(); this.onChanged?.([], [...this.skipped]); this.scheduleScan(); }
  private clearAndNotify(): void { for (const entry of this.entries.values()) markEntryStale(entry, "Image translation disabled"); this.entries.clear(); this.onChanged?.([], [...this.skipped]); }
}
