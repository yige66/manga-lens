import type { PageState, ScannerSettings, SourceIdentity } from "../shared/contracts.js";

import type { RecognizedRegion } from "../detect/recognition.js";

export type ProcessingPhase = Extract<PageState["phase"], "detecting" | "translating" | "rendering">;

export interface PhaseWatchdogState {
  phase: ProcessingPhase;
  startedAt: number;
  deadline: number;
  timeoutMs: number;
  generation: number;
  requestId?: string;
  onTimeout?: () => void;
}

export interface ImageEntry {
  element: HTMLImageElement;
  sourceIdentity: SourceIdentity;
  generation: number;
  phase: PageState["phase"];
  settings: ScannerSettings;
  state: PageState;
  /** Undefined until local recognition finishes; [] is a confirmed negative. */
  recognized?: RecognizedRegion[];
  recognitionFailures?: number;
  retryRecognitionAt?: number;
  pageRequest?: AbortController;
  /** Final coverage count for the image button. Unset while awaiting a result. */
  renderedTranslations?: number;
  phaseWatchdog?: PhaseWatchdogState;
  skipped?: string;
}

export function sourceIdentityKey(identity: SourceIdentity): string {
  return `${identity.url}|${identity.natural.width}x${identity.natural.height}|${identity.contentHash}`;
}

export function imageSourceIdentity(image: HTMLImageElement, contentHash?: string): SourceIdentity {
  const url = image.currentSrc || image.src || "";
  const natural = { width: image.naturalWidth, height: image.naturalHeight };
  return { url, natural, contentHash: contentHash ?? image.dataset.mangaLensContentHash ?? simpleHash(`${url}|${natural.width}x${natural.height}`) };
}

export function createImageEntry(image: HTMLImageElement, settings: ScannerSettings, contentHash?: string, pageIndex = 0): ImageEntry {
  const sourceIdentity = imageSourceIdentity(image, contentHash);
  const pageId = `frame-${window.top === window ? "top" : "frame"}-image-${pageIndex}`;
  const state: PageState = {
    pageId,
    imageUrl: sourceIdentity.url,
    sourceIdentity: sourceIdentityKey(sourceIdentity),
    natural: [sourceIdentity.natural.width, sourceIdentity.natural.height],
    phase: "idle",
    autoQueued: false,
    autoAttempts: 0,
    generation: 0,
    provider: settings.provider,
    targetLang: settings.targetLang,
    blocks: [],
    pageVision: { attempted: 0, matched: 0, backfilled: 0, added: 0 },
    entries: [],
    renderPass: 0,
    parentPlates: 0,
    artRejected: 0,
    maskPlates: 0,
    rectPlates: 0,
    forcedPlates: 0,
    finalFallbacks: 0,
    orphanGroups: 0,
    showingTranslation: false,
    errors: [],
    updatedAt: Date.now(),
    backfill: { candidates: 0, attempted: 0, succeeded: 0, failed: 0, remaining: 0, elapsedMs: 0, lastError: null },
    backfillExcluded: {},
    backfillLog: [],
    rawProviderResponses: []
  };
  return { element: image, sourceIdentity, generation: 0, phase: "idle", settings: { ...settings }, state };
}

export function markEntryStale(entry: ImageEntry, reason = "Image source changed"): void {
  entry.pageRequest?.abort();
  entry.phaseWatchdog = undefined;
  entry.generation += 1;
  entry.phase = "stale";
  entry.state.phase = "stale";
  entry.state.generation = entry.generation;
  entry.state.errors = [...entry.state.errors, reason];
  clearTranslationBudget(entry.state);
  entry.state.updatedAt = Date.now();
}

export function resetEntryForRetry(entry: ImageEntry, reason = "STALE_ELEMENT: Image left the document"): void {
  entry.pageRequest?.abort();
  entry.phaseWatchdog = undefined;
  entry.generation += 1;
  entry.phase = "idle";
  entry.state.phase = "idle";
  entry.state.generation = entry.generation;
  entry.state.errors = [reason];
  entry.state.showingTranslation = false;
  clearTranslationBudget(entry.state);
  entry.state.updatedAt = Date.now();
}

function clearTranslationBudget(state: PageState): void {
  delete state.translationStartedAt;
  delete state.translationDeadline;
  delete state.phaseReentries;
}

export function markEntryFailed(entry: ImageEntry, reason: string): void {
  entry.pageRequest?.abort();
  entry.phaseWatchdog = undefined;
  entry.generation += 1;
  entry.phase = "failed";
  entry.state.phase = "failed";
  entry.state.generation = entry.generation;
  entry.state.errors = [reason.slice(0, 256)];
  entry.state.showingTranslation = false;
  entry.state.updatedAt = Date.now();
}

export function refreshEntry(entry: ImageEntry, settings: ScannerSettings, contentHash?: string): boolean {
  const nextIdentity = imageSourceIdentity(entry.element, contentHash);
  const changed = sourceIdentityKey(nextIdentity) !== sourceIdentityKey(entry.sourceIdentity) || !entry.element.isConnected;
  if (entry.element.isConnected && changed) markEntryStale(entry);
  if (!entry.element.isConnected) resetEntryForRetry(entry);
  entry.settings = { ...settings };
  return changed;
}

export function isGenerationCurrent(entry: ImageEntry, generation: number): boolean {
  return entry.generation === generation && entry.phase !== "stale" && entry.phase !== "failed" && entry.element.isConnected;
}

function simpleHash(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index++) { hash ^= value.charCodeAt(index); hash = Math.imul(hash, 16777619); }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
