import { readImage } from "./image-pixels.js";
import { detectBlocksWithFallback } from "./detect-runner.js";
import { recognizeImage } from "./preflight.js";
import { BatchTimeoutError, PhaseTimeoutError, phaseErrorMessage, phaseTimeoutMs, withBatchTimeout, withEntryFailureBoundary, withTranslationBudgetSignal } from "./phase.js";
import { enterPhase, startPhaseWatchdog, updatePhaseWatchdogRequest, withPhaseWatchdog } from "./phase-watchdog.js";
import { getImageGeometry } from "./geometry.js";
import { createImageEntry, isGenerationCurrent, markEntryFailed, resetEntryForRetry, type ImageEntry } from "./image-entry.js";
import { ImageScanner } from "./scanner.js";
import { installTextCard } from "./text-card.js";
import { OverlayHost } from "./overlay-host.js";
import { DEFAULT_SETTINGS, type BackfillRequestStatus, type MangaLensDebug, type MetricsReport, type MLResponse, type PageState, type ProviderRequest, type TextBlock, type ProviderResult, type ScannerSettings } from "../shared/contracts.js";
import { filterUnknownProviderIds, normalizeEnabled, normalizeTargetLang, validateProviderResult } from "../shared/validation.js";
import { buildContactSheet, buildSingleBlockCrop, buildSkippedCrop } from "../providers/sheet.js";
import { SingleBlockRetries } from "../providers/single-retry.js";
import { runPageVision } from "../providers/page-vision.js";
import { pairRegions } from "../providers/region-pairs.js";
import { reviewPageLanguage } from "../providers/page-language.js";
import { BackfillPolicy, EmptyRetryPolicy, classifyBackfillResult, mergeBatchResult, mergeRetryResult, orderCoveragePlans, planCoverage, requestForBatch, requestForCoverage, runCoveragePool, selectBackfillDetails, splitCoveragePlan, splitProviderBatches, summarizeCoverage, type BatchCoverage, type CoveragePlan } from "../providers/coverage.js";
import { ART_WARNING, assessTextLikelihood, filterBackfillByLikelihood, isCreditLine, selectEmptyRetryBlocks } from "../render/quality.js";
import { filterDetectedBlocks } from "./detection-stages.js";
import { providerBatchTimeoutMs, providerTranslationBudgetMs } from "../shared/provider-timeouts.js";
import { AutoTranslateQueue } from "./auto-translate-queue.js";

const DEBUG_CHANNEL = "manga-lens-debug-v1";
const MAX_CONSECUTIVE_BACKFILL_FAILURES = 3;
const TRANSLATION_TERMINAL_GRACE_MS = 5_000;
const WATCHDOG_GRACE_MS = 2_000;
const host = new OverlayHost(document);
const settings: ScannerSettings = { ...DEFAULT_SETTINGS, glossary: [...DEFAULT_SETTINGS.glossary], providerConfig: { ...DEFAULT_SETTINGS.providerConfig } };
const buttons = new Map<string, HTMLButtonElement>();
let debugListenerInstalled = false;
let debugSnapshotTimer: number | undefined;
let lastCoverageImage: HTMLImageElement | undefined;
const autoQueue = new AutoTranslateQueue({
  win: window,
  isEnabled: () => settings.enabled && settings.imageTranslationEnabled && settings.autoTranslate,
  translate: (entry) => translateEntry(entry as ImageEntry),
  onChanged: () => publishDebugSnapshot()
});
const dismissCard = installTextCard(host, () => settings.contextMenuEnabled);
let scanning = false;
const tracked = new Map<string, ImageEntry>();
const scanner = new ImageScanner({ settings, onChanged: (entries) => {
  renderEntries(entries);
  if (!settings.enabled || !settings.imageTranslationEnabled || !settings.autoTranslate) autoQueue.clear();
  void preflight();
  publishDebugSnapshot();
} });

/** Process visible pages first, one raster at a time. A scanner refresh,
 * a recycled image, or a disabled setting invalidates an in-flight result. */
async function preflight(): Promise<void> {
  if (scanning) return;
  scanning = true;
  try {
    while (settings.enabled && settings.imageTranslationEnabled && (settings.buttonEnabled || settings.autoTranslate)) {
      const viewport = window.innerHeight || 900;
      const entry = scanner.getEntries().find(item => {
        if (item.recognized || !item.element.complete || item.element.hidden ||
            (item.retryRecognitionAt ?? 0) > Date.now()) return false;
        const r = item.element.getBoundingClientRect();
        return r.width >= 80 && r.height >= 40 && r.bottom >= -viewport && r.top <= 2 * viewport;
      });
      if (!entry) break;
      const generation = entry.generation;
      const regions = await recognizeImage(entry).catch(error => {
        if (error instanceof Error && error.message === "IMAGE_BLANK") return [];
        return undefined;
      });
      if (scanner.entries.get(entry.element) !== entry || !isGenerationCurrent(entry, generation)) continue;
      if (imageUrl(entry.element) !== entry.sourceIdentity.url) { scanner.scheduleScan(); break; }
      if (!regions) {
        // A temporary decoder or worker failure is not a confirmed blank.
        const failures = entry.recognitionFailures = (entry.recognitionFailures ?? 0) + 1;
        const delay = failures <= 2 ? failures * 1500 : Infinity;
        entry.retryRecognitionAt = Date.now() + delay;
        entry.state.warning = "recognition-unavailable";
        if (settings.debug) entry.element.dataset.mlRecognized = "error";
        if (Number.isFinite(delay)) window.setTimeout(() => scanner.scheduleScan(), delay);
        continue;
      }
      entry.recognized = regions;
      entry.state.warning = undefined;
      if (settings.debug) entry.element.dataset.mlRecognized = String(regions.length);
      renderEntries(scanner.getEntries());
      if (regions.length && settings.autoTranslate) void autoQueue.enqueue(entry);
    }
  } finally { scanning = false; }
}
const stopPhaseWatchdog = startPhaseWatchdog(() => scanner.getEntries(), cancelTranslationRequest, publishEntryState, undefined, () => publishDebugSnapshot());
window.addEventListener("pagehide", () => stopPhaseWatchdog(), { once: true });

void bootstrap();

async function bootstrap(): Promise<void> {
  if (typeof chrome !== "undefined" && chrome.storage?.local) {
    const stored = await chrome.storage.local.get(null);
    // Old profiles can contain a source choice. Detection is always automatic.
    Object.assign(settings, stored, { sourceLang: DEFAULT_SETTINGS.sourceLang });
    settings.targetLang = normalizeTargetLang(stored.targetLang);
    settings.enabled = normalizeEnabled(stored.enabled);
    if (stored.providerConfig && typeof stored.providerConfig === "object") settings.providerConfig = stored.providerConfig as ScannerSettings["providerConfig"];
    if (Array.isArray(stored.glossary)) settings.glossary = stored.glossary as ScannerSettings["glossary"];
    chrome.storage.onChanged.addListener(handleSettingsChange);
  }
  applySettings();
}

function applySettings(): void {
  host.setImageLayerVisible(settings.enabled);
  if (!settings.contextMenuEnabled) dismissCard();
  if (!settings.enabled) {
    scanner.stop();
    host.clearDebug();
  }
  // setSettings drops the old entries before notifying us of the new scan.
  for (const image of scanner.entries.keys()) {
    if (image.dataset.mlCoverage) clearCoverage(image);
    delete image.dataset.mlRecognized;
  }
  if (document.documentElement.dataset.mlCoverage) document.documentElement.removeAttribute("data-ml-coverage");
  lastCoverageImage = undefined;
  delete document.documentElement.dataset.mlVision;
  scanner.setSettings(settings);
  if (settings.enabled) scanner.start();
  installDebugBridge();
}

function handleSettingsChange(changes: { [key: string]: chrome.storage.StorageChange }, areaName: string): void {
  if (areaName !== "local") return;
  let changed = false;
  for (const [key, change] of Object.entries(changes)) {
    if (key === "sourceLang" || !(key in settings)) continue;
    if (key === "enabled") settings.enabled = normalizeEnabled(change.newValue);
    else if (key === "targetLang") settings.targetLang = normalizeTargetLang(change.newValue);
    else if (key === "providerConfig" && change.newValue && typeof change.newValue === "object") settings.providerConfig = change.newValue as ScannerSettings["providerConfig"];
    else if (key === "glossary" && Array.isArray(change.newValue)) settings.glossary = change.newValue as ScannerSettings["glossary"];
    else (settings as unknown as Record<string, unknown>)[key] = change.newValue;
    changed = true;
  }
  if (changed) {
    applySettings();
    publishDebugSnapshot();
  }
}

function renderEntries(entries: ImageEntry[]): void {
  const active = new Set(entries.filter(entry => entry.recognized?.length).map(entry => entry.state.pageId));
  for (const [id, old] of tracked) if (!active.has(id)) {
    if (old.element.dataset.mlCoverage) clearCoverage(old.element);
    host.clearPage(id);
    tracked.delete(id);
  }
  for (const entry of entries) {
    if (active.has(entry.state.pageId)) tracked.set(entry.state.pageId, entry);
    if ((entry.phase === "stale" || entry.phase === "idle") && entry.element.dataset.mlCoverage) {
      clearCoverage(entry.element);
    }
  }
  for (const [pageId, button] of buttons) if (!active.has(pageId)) { button.remove(); buttons.delete(pageId); }
  if (!settings.enabled || !settings.buttonEnabled) return;
  entries.forEach((entry) => {
    if (!active.has(entry.state.pageId)) return;
    if (buttons.has(entry.state.pageId)) { refreshButton(entry); return; }
    const button = host.button(entry, () => {
      if (scanner.entries.get(entry.element) !== entry || imageUrl(entry.element) !== entry.sourceIdentity.url) return;
      if (entry.state.phase === "ready") toggleEntry(entry.state.pageId);
      else void autoQueue.request(entry).catch(() => undefined);
    });
    buttons.set(entry.state.pageId, button);
  });
}

// The document slot describes the last completed image. Keep the per-image copy
// for concurrent translations, and invalidate it when readers recycle an <img>.
function clearCoverage(image: HTMLImageElement): void {
  image.removeAttribute("data-ml-coverage");
  if (lastCoverageImage === image) {
    document.documentElement.removeAttribute("data-ml-coverage");
    lastCoverageImage = undefined;
  }
}

function publishCoverage(entry: ImageEntry, detected: TextBlock[], failure?: string): void {
  if (!entry.element.isConnected || imageUrl(entry.element) !== entry.sourceIdentity.url) return;
  const state = entry.state;
  const report = summarizeCoverage(detected, state.blocks, failure ? [] : state.entries, state.skippedReasons ?? [], failure);
  entry.renderedTranslations = report.translated;
  state.skippedReasons = report.skippedReasons;
  state.skippedRegions = report.skippedReasons.map(item => item.blockId);
  const required = state.blocks.filter(block => block.sourceText.trim() && !isCreditLine(block));
  const paired = planCoverage(required, failure ? [] : state.entries, []);
  const serialized = JSON.stringify({ pageId: state.pageId, ...report, recognized: required.length,
    paired: paired.coveredBlocks.length, missing: paired.uncoveredBlocks, unresolved: state.uncoveredBlocks });
  entry.element.dataset.mlCoverage = serialized;
  document.documentElement.dataset.mlCoverage = serialized;
  lastCoverageImage = entry.element;
}

const STALE_ELEMENT_ERROR = "STALE_ELEMENT: Image left the document";

function imageUrl(image: HTMLImageElement): string {
  return image.currentSrc || image.src || "";
}

function rebindDisconnectedEntry(entry: ImageEntry): ImageEntry {
  if (entry.element.isConnected) return entry;
  const image = [...document.images].find((candidate) => candidate.isConnected && imageUrl(candidate) === entry.state.imageUrl);
  if (!image) {
    resetEntryForRetry(entry, STALE_ELEMENT_ERROR);
    throw new Error(STALE_ELEMENT_ERROR);
  }

  const existing = scanner.entries.get(image);
  scanner.entries.delete(entry.element);
  if (existing && existing !== entry) {
    host.clearPage(entry.state.pageId);
    renderEntries(scanner.getEntries());
    publishDebugSnapshot();
    return existing;
  }

  const replacement = createImageEntry(image, settings, undefined, [...document.images].indexOf(image));
  replacement.state.pageId = entry.state.pageId;
  replacement.generation = entry.generation + 1;
  replacement.state.generation = replacement.generation;
  scanner.entries.set(image, replacement);
  host.clearPage(entry.state.pageId);
  renderEntries(scanner.getEntries());
  publishDebugSnapshot();
  return replacement;
}

function assertCurrentEntry(entry: ImageEntry, generation: number): void {
  if (!entry.element.isConnected) throw new Error(STALE_ELEMENT_ERROR);
  if (!isGenerationCurrent(entry, generation)) throw new Error("STALE");
}

function publishEntryState(entry: ImageEntry): void {
  try { host.setTranslationVisible(entry.state.pageId, false); } catch { /* keep the retry state authoritative */ }
  try { refreshButton(entry); } catch { /* keep the retry state authoritative */ }
  try { publishDebugSnapshot(); } catch { /* keep the retry state authoritative */ }
}

function recordTranslationFailure(entry: ImageEntry, _phase: "failed" | "idle", message: string): void {
  const reason = message.slice(0, 256);
  if (entry.phase !== "failed" || entry.state.phase !== "failed" || entry.state.errors[0] !== reason) markEntryFailed(entry, reason);
  publishEntryState(entry);
}

function cancelTranslationRequest(requestId: string): void {
  try {
    void chrome.runtime.sendMessage({ type: "ML_CANCEL_TRANSLATE_IMAGE", version: "1", requestId }).catch(() => undefined);
  } catch {
    // The phase is already timing out; cancellation is best effort if the runtime is gone.
  }
}

async function translateEntry(initialEntry: ImageEntry): Promise<string> {
  if (!settings.enabled || !settings.imageTranslationEnabled || !initialEntry.recognized?.length ||
      scanner.entries.get(initialEntry.element) !== initialEntry || imageUrl(initialEntry.element) !== initialEntry.sourceIdentity.url)
    return initialEntry.state.pageId;
  let entry = initialEntry;
  let generation = entry.generation;
  let attempt: { detected: TextBlock[]; regions: TextBlock[] } | undefined;
  const translationBudgetMs = providerTranslationBudgetMs({
    kind: settings.provider,
    translateBudgetMs: settings.providerConfig.translateBudgetMs
  });
  try {
    return await withEntryFailureBoundary(() => entry, async () => {
      entry = rebindDisconnectedEntry(entry);
      if (!entry.recognized?.length || scanner.entries.get(entry.element) !== entry) return entry.state.pageId;
      if (entry.state.phase === "failed") resetEntryForRetry(entry, "Retry");
      if (entry.state.phase === "ready") {
        if (!entry.state.showingTranslation) {
          entry.state.showingTranslation = true;
          host.setTranslationVisible(entry.state.pageId, true);
          refreshButton(entry);
          publishDebugSnapshot();
        }
        return entry.state.pageId;
      }
      clearCoverage(entry.element);
      entry.renderedTranslations = undefined;
      const translationStartedAt = entry.state.translationStartedAt ?? Date.now();
      entry.state.translationStartedAt = translationStartedAt;
      entry.state.translationDeadline ??= translationStartedAt + translationBudgetMs;

      const started = performance.now();
      generation = entry.generation;
      const detectingTimeoutMs = phaseTimeoutMs("detecting");
      enterPhase(entry, "detecting", detectingTimeoutMs);
      refreshButton(entry);
      publishDebugSnapshot();
      if (!entry.element.isConnected) throw new Error(STALE_ELEMENT_ERROR);
      const detecting = await withPhaseWatchdog(entry, "detecting", async () => {
        const loaded = await readImage(entry);
        assertCurrentEntry(entry, generation);
        const result = await detectBlocksWithFallback(loaded.imageData, { timeoutMs: detectingTimeoutMs });
        return { loaded, result };
      }, detectingTimeoutMs);
      const { loaded, result } = detecting;
      assertCurrentEntry(entry, generation);
      const { art, providerBlocks: candidates, detectorSkipped, creditRects } = filterDetectedBlocks(loaded, result.blocks, result);
      const blocks: TextBlock[] = [];
      assertCurrentEntry(entry, generation);
      entry.state.blocks = blocks;
      attempt = { detected: result.blocks, regions: blocks };
      entry.state.artRejected = art.skipped.length;
      entry.state.warning = [art.skipped.length && ART_WARNING, detectorSkipped.some(item => item.reason === "credit-line") && "credit-line"].filter(Boolean).join("; ") || undefined;
      const singleRetries = new SingleBlockRetries();
      entry.state.singleBlockRetries = singleRetries.stats;
      entry.state.skippedReasons = detectorSkipped;
      entry.state.skippedRegions = detectorSkipped.map((item) => item.blockId);
      entry.state.uncoveredBlocks = [];
      entry.state.detectMs = result.ms || performance.now() - started;
      const translationDeadline = entry.state.translationDeadline ?? (translationStartedAt + translationBudgetMs);
      enterPhase(entry, "translating", translationBudgetMs, translationStartedAt);
      refreshButton(entry);
      const providerStarted = performance.now();
      const reservedId = Math.max(-1, ...result.blocks.map(block => block.id));
      const pageRequest = entry.pageRequest = new AbortController();
      const vision = await runPageVision(loaded.imageData, [], entry.settings, {
        deadline: translationDeadline - WATCHDOG_GRACE_MS, reservedId, signal: pageRequest.signal
      }).finally(() => { if (entry.pageRequest === pageRequest) delete entry.pageRequest; });
      assertCurrentEntry(entry, generation);
      entry.state.pageVision = vision.stats;
      blocks.push(...pairRegions(loaded.imageData, entry.recognized ?? [], vision.blocks, candidates,
        Math.max(reservedId, ...vision.blocks.map(block => block.id)) + 1));
      const byId = new Map(blocks.map(block => [block.id, block]));
      const pageEntries = vision.entries.filter(item => byId.has(item.blockId)).map(item => ({
        ...item, textRect: byId.get(item.blockId)!.rect
      }));
      const missing = new Set(planCoverage(blocks, pageEntries, []).uncoveredBlocks);
      const providerBlocks = blocks.filter(block => missing.has(block.id));
      const updateCrops = (crops: ProviderResult["entries"]) => {
        entry.state.entries = [...pageEntries, ...crops].map((item, id) => ({ ...item, id }));
      };
      updateCrops([]);
      if (!blocks.length) throw new Error("No translatable regions");
      const batchTimeoutMs = providerBatchTimeoutMs(settings.providerConfig, translationBudgetMs);
      const initialBatches = orderCoveragePlans(splitProviderBatches(providerBlocks));
      const batchConcurrency = Math.max(1, Math.floor(settings.providerConfig.batchConcurrency ?? (settings.providerConfig.kind === "openai" ? 3 : 1)));
      const remainingTranslationBudget = () => Math.max(0, translationDeadline - Date.now());
      const request: ProviderRequest = {
        version: "1",
        requestId: crypto.randomUUID(),
        pageId: entry.state.pageId,
        provider: settings.provider,
        sourceLang: settings.sourceLang,
        targetLang: settings.targetLang,
        sourceIdentity: entry.state.sourceIdentity.length <= 256 ? entry.state.sourceIdentity : entry.sourceIdentity.contentHash,
        generation,
        detectorVersion: settings.detectorVersion,
        styleVersion: settings.styleVersion,
        image: { dataUrl: "", width: loaded.imageData.width, height: loaded.imageData.height },
        blocks,
        glossary: settings.glossary,
        pageContext: blocks.map(b => b.sourceText.trim()).filter(Boolean).join("\n").slice(0, 4096),
        styleHints: { preserveLineCount: true, allowedOrientations: ["h", "v"], maxFontSize: 26, minFontSize: 6 },
        attempt: 0
      };
      updatePhaseWatchdogRequest(entry, request.requestId);
      const translateOnce = async (next: ProviderRequest, signal: AbortSignal): Promise<ProviderResult> => {
        updatePhaseWatchdogRequest(entry, next.requestId);
        if (!settings.enabled || !isGenerationCurrent(entry, generation) || signal.aborted) throw new Error("TRANSLATE_ABORTED");
        const cancel = () => cancelTranslationRequest(next.requestId);
        try {
          const response = await withTranslationBudgetSignal(translationDeadline, signal, async (budgetSignal) => {
            budgetSignal.addEventListener("abort", cancel, { once: true });
            try {
              const result = await chrome.runtime.sendMessage({ type: "ML_TRANSLATE_IMAGE", version: "1", requestId: next.requestId, payload: next });
              if (budgetSignal.aborted) throw new Error("TRANSLATE_ABORTED");
              return result;
            } finally {
              budgetSignal.removeEventListener("abort", cancel);
            }
          });
          if (signal.aborted) throw new Error("TRANSLATE_ABORTED");
          assertCurrentEntry(entry, generation);
          const typed = response as MLResponse<ProviderResult>;
          if (!typed || typed.requestId !== next.requestId) throw new Error("SCHEMA_INVALID:response-requestId-mismatch");
          if (!typed.ok) throw new Error(typed.error?.message ?? "Provider request failed");
          if (typed.payload && typeof typed.payload === "object" && !Array.isArray((typed.payload as ProviderResult).uncoveredBlocks)) (typed.payload as ProviderResult).uncoveredBlocks = [];
          const rawResponse = typed.payload && typeof typed.payload === "object" ? (typed.payload as ProviderResult).usage?.rawResponse : undefined;
          if (typeof rawResponse === "string") {
            entry.state.rawProviderResponses = [...(entry.state.rawProviderResponses ?? []), rawResponse].slice(-3);
          }
          if (typed.payload && typeof typed.payload === "object" && Array.isArray((typed.payload as ProviderResult).entries)) {
            const filtered = filterUnknownProviderIds(typed.payload as ProviderResult, next);
            if (filtered.invalidProviderIds.length) {
              typed.payload = filtered.result;
              entry.state.skippedReasons = [
                ...(entry.state.skippedReasons ?? []),
                ...filtered.invalidProviderIds.filter((blockId): blockId is number => Number.isInteger(blockId)).map((blockId) => ({ blockId, reason: "invalid-provider-id" }))
              ];
            }
          }
          const plausibility = plausibleResultReason(typed.payload, next);
          if (plausibility) throw new Error("SCHEMA_INVALID:" + plausibility);
          return typed.payload;
        } finally {
          signal.removeEventListener("abort", cancel);
        }
      };
      const providerResult = await withPhaseWatchdog(entry, "translating", async (signal) => {
        const translateWithSchemaRetry = async (next: ProviderRequest, signal: AbortSignal): Promise<ProviderResult> => {
          try {
            return await translateOnce(next, signal);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (next.attempt === 0 && /entries|JSON|SCHEMA/i.test(message)) {
              return await translateOnce({ ...next, requestId: crypto.randomUUID(), attempt: 1 }, signal);
            }
            throw error;
          }
        };
        const emptyResult: ProviderResult = {
          version: "1", requestId: request.requestId, pageId: request.pageId, provider: request.provider,
          targetLang: request.targetLang, cached: true, entries: [], skippedBlocks: [], uncoveredBlocks: []
        };
        let result = emptyResult;
        let batchFailed = false;
        let budgetExhausted = false;
        const budgetUncovered = new Set<number>();
        const timedOutBlocks = new Set<number>();
        const batchRuns: BatchCoverage[] = [];
        const markPlanUncovered = (plan: CoveragePlan): void => {
          for (const block of plan.retryBlocks) budgetUncovered.add(block.sourceId);
        };
        const budgetResult = (next: ProviderRequest, plan: CoveragePlan): ProviderResult => ({
          ...emptyResult,
          requestId: next.requestId,
          cached: false,
          uncoveredBlocks: plan.retryBlocks.map((block) => block.sourceId),
          warning: "partial-coverage"
        });
        const runBatch = async (next: ProviderRequest, plan: CoveragePlan): Promise<{ result: ProviderResult; timedOut: boolean; budgetExhausted: boolean }> => {
          const remainingBudget = remainingTranslationBudget();
          if (remainingBudget <= 0) {
            budgetExhausted = true;
            batchFailed = true;
            markPlanUncovered(plan);
            return { result: budgetResult(next, plan), timedOut: true, budgetExhausted: true };
          }
          const startedBatch = performance.now();
          const timeoutMs = Math.min(batchTimeoutMs, remainingBudget);
          try {
            const result = await withBatchTimeout((batchSignal) => translateWithSchemaRetry(next, batchSignal), timeoutMs, signal);
            const exhausted = remainingTranslationBudget() <= 0;
            if (exhausted) budgetExhausted = true;
            return { result, timedOut: false, budgetExhausted: exhausted };
          } catch (error) {
            if (signal.aborted) throw error;
            if (!isBatchTimeout(error)) throw error;
            batchFailed = true;
            const exhausted = remainingTranslationBudget() <= 0;
            if (exhausted) {
              budgetExhausted = true;
              markPlanUncovered(plan);
              return {
                result: {
                  ...emptyResult,
                  requestId: next.requestId,
                  cached: false,
                  uncoveredBlocks: plan.retryBlocks.map((block) => block.sourceId),
                  warning: "batch-timeout",
                  usage: { elapsedMs: performance.now() - startedBatch }
                },
                timedOut: true,
                budgetExhausted: true
              };
            }
            markPlanUncovered(plan);
            return {
              result: {
                ...emptyResult,
                requestId: next.requestId,
                cached: false,
                uncoveredBlocks: plan.retryBlocks.map((block) => block.sourceId),
                warning: "batch-timeout",
                usage: { elapsedMs: performance.now() - startedBatch }
              },
              timedOut: true,
              budgetExhausted: exhausted
            };
          }
        };
        const skippedCredits = new Set<number>();
        const retrySkipped = async (plan: CoveragePlan, batch: ProviderResult) => {
          if (!batch.skippedBlocks.length) return;
          const noText = parseNoTextProviderBlocks(batch.warning);
          const candidates = plan.retryBlocks.flatMap(({ sourceId, ...block }) => {
            if (noText.has(sourceId) && block.source !== "bubble") return [];
            const sourceText = block.sourceText.trim() || batch.skippedSources?.[sourceId] || "";
            if (isCreditLine({ ...block, sourceText })) {
              skippedCredits.add(sourceId);
              detectorSkipped.push({ blockId: sourceId, reason: "credit-line" });
              return [];
            }
            return [{ ...block, id: sourceId, sourceText }];
          });
          await singleRetries.run(result, candidates, block => assessTextLikelihood(loaded.imageData, block).score,
            async (block, remaining) => {
              const dataUrl = buildSkippedCrop(loaded.imageData, block);
              const timeout = Math.min(batchTimeoutMs, remaining());
              if (timeout <= 0) throw new Error("Single retry budget exhausted");
              const next: ProviderRequest = {
                ...request, requestId: crypto.randomUUID(), blocks: [block], image: { ...request.image, dataUrl },
                attempt: 1, skipCache: true, singleBlockRetry: true
              };
              return withBatchTimeout(retrySignal => translateOnce(next, retrySignal), timeout, signal);
            }, signal, remainingTranslationBudget);
        };
        const initialPool = await runCoveragePool(
          initialBatches,
          batchConcurrency,
          () => !budgetExhausted && remainingTranslationBudget() > 0,
          async (batch) => {
            const single = batch.retryBlocks.length === 1;
            const crop = single ? buildSingleBlockCrop(loaded.imageData, batch.retryBlocks[0])
              : buildContactSheet(loaded.imageData, batch.retryBlocks);
            const batchRequest = requestForBatch(request, batch, crop.dataUrl);
            if (single) batchRequest.singleBlockRetry = true;
            return runBatch(batchRequest, batch);
          }
        );
        if (initialPool.skipped.length) {
          budgetExhausted = true;
          batchFailed = true;
          for (const remaining of initialPool.skipped) markPlanUncovered(remaining);
        }
        for (const completed of initialPool.completed) {
          const batch = completed.plan;
          const batchRun = completed.value;
          batchRuns.push({ plan: batch, result: batchRun.result, timedOut: batchRun.timedOut });
          if (batchRun.timedOut) for (const block of batch.retryBlocks) timedOutBlocks.add(block.sourceId);
          result = mergeBatchResult(result, batchRun.result, batch);
          updateCrops(result.entries);
          if (batchRun.budgetExhausted) budgetExhausted = true;
        }
        // Publish every completed batch before optional requests can hit the page deadline.
        for (const { plan, value } of initialPool.completed) await retrySkipped(plan, value.result);
        entry.state.providerConcurrencyPeak = Math.max(entry.state.providerConcurrencyPeak ?? 0, initialPool.peakConcurrency);
        const attemptedCoverageBlocks = new Set<number>();
        const retryableProviderBlocks = () => providerBlocks.filter((block) => !timedOutBlocks.has(block.id) && !skippedCredits.has(block.id));
        let coverage = planCoverage(retryableProviderBlocks(), result.entries, [], result.uncoveredBlocks.filter((id) => !timedOutBlocks.has(id)));
        for (let retryAttempt = 0; retryAttempt < 4 && coverage.uncoveredBlocks.length > 0 && !budgetExhausted; retryAttempt++) {
          const retryPlans = splitCoveragePlan(coverage, 16).filter((candidate) => candidate.retryBlocks.some((block) => !attemptedCoverageBlocks.has(block.sourceId)));
          if (!retryPlans.length) break;
            const pendingPlans = orderCoveragePlans(retryPlans.flatMap((retryPlan) => {
              const pending = retryPlan.retryBlocks.filter((block) => !attemptedCoverageBlocks.has(block.sourceId));
              if (!pending.length) return [];
              for (const block of pending) attemptedCoverageBlocks.add(block.sourceId);
              return [{ ...retryPlan, retryBlocks: pending, uncoveredBlocks: pending.map((block) => block.sourceId) }];
            }));
            if (!pendingPlans.length) break;
            const retryPool = await runCoveragePool(
              pendingPlans,
              batchConcurrency,
              () => !budgetExhausted && remainingTranslationBudget() > 0,
              async (batchPlan) => {
                const retryRequest = requestForCoverage(request, batchPlan, buildContactSheet(loaded.imageData, batchPlan.retryBlocks).dataUrl);
                return runBatch(retryRequest, batchPlan);
              }
            );
            if (retryPool.skipped.length) {
              budgetExhausted = true;
              batchFailed = true;
              for (const remaining of retryPool.skipped) markPlanUncovered(remaining);
            }
            entry.state.providerConcurrencyPeak = Math.max(entry.state.providerConcurrencyPeak ?? 0, retryPool.peakConcurrency);
            for (const completed of retryPool.completed) {
              const batchPlan = completed.plan;
              const retryRun = completed.value;
              batchRuns.push({ plan: batchPlan, result: retryRun.result, timedOut: retryRun.timedOut });
              if (retryRun.timedOut) for (const block of batchPlan.retryBlocks) timedOutBlocks.add(block.sourceId);
              result = mergeRetryResult(result, retryRun.result, batchPlan);
              updateCrops(result.entries);
              if (retryRun.budgetExhausted) budgetExhausted = true;
          }
            for (const { plan, value } of retryPool.completed) await retrySkipped(plan, value.result);
            coverage = planCoverage(retryableProviderBlocks(), result.entries, [], result.uncoveredBlocks.filter((id) => !timedOutBlocks.has(id)));
        }
        const emptyRetryCandidates = selectEmptyRetryBlocks(loaded.imageData, providerBlocks.filter(block => !skippedCredits.has(block.id)), result.uncoveredBlocks);
        const emptyRetryPolicy = new EmptyRetryPolicy(emptyRetryCandidates, performance.now());
        const emptyRetryFinal = new Set<number>();
        const markEmptyRetryFinal = (blockId: number): void => {
          emptyRetryFinal.add(blockId);
          entry.state.skippedReasons = [...(entry.state.skippedReasons ?? []), { blockId, reason: "provider-empty-final" }];
          const marker = `provider-empty-final:${blockId}`;
          if (!result.warning?.split("; ").includes(marker)) result.warning = [result.warning, marker].filter(Boolean).join("; ");
        };
        while (!budgetExhausted && remainingTranslationBudget() >= 30_000) {
          const block = emptyRetryPolicy.next(performance.now());
          if (!block) break;
          const retryPlan: CoveragePlan = {
            coveredBlocks: [], skippedBlocks: [], uncoveredBlocks: [block.id],
            retryBlocks: [{ ...block, id: 0, sourceId: block.id }]
          };
          const retryRequest = requestForCoverage(request, retryPlan, buildSingleBlockCrop(loaded.imageData, block).dataUrl);
          const retryStarted = performance.now();
          try {
            const retried = await withBatchTimeout((retrySignal) => translateOnce(retryRequest, retrySignal), Math.max(1, Math.min(remainingTranslationBudget(), emptyRetryPolicy.remaining(performance.now()) || batchTimeoutMs)), signal);
            result = mergeRetryResult(result, retried, retryPlan);
            updateCrops(result.entries);
            if (!retried.entries.some((entry) => entry.blockId === block.id)) {
              markEmptyRetryFinal(block.id);
              result.skippedBlocks = [...new Set([...result.skippedBlocks, block.id])];
            }
          } catch (error) {
            if (signal.aborted) throw error;
            markEmptyRetryFinal(block.id);
            result.skippedBlocks = [...new Set([...result.skippedBlocks, block.id])];
            if (isBatchTimeout(error) && remainingTranslationBudget() <= 0) budgetExhausted = true;
          }
          if (!emptyRetryFinal.has(block.id) && !result.entries.some((entry) => entry.blockId === block.id)) markEmptyRetryFinal(block.id);
          if (performance.now() - retryStarted > 90_000 || remainingTranslationBudget() <= 0) budgetExhausted = true;
        }
        const excludedReasons = new Map<number, string>();
        for (const blockId of emptyRetryFinal) excludedReasons.set(blockId, "provider-empty-final");
        for (const item of detectorSkipped) if (!excludedReasons.has(item.blockId)) excludedReasons.set(item.blockId, `detector-${item.reason}`);
        const noTextProviderBlocks = parseNoTextProviderBlocks(result.warning);
        for (const blockId of result.skippedBlocks) if (!excludedReasons.has(blockId)) excludedReasons.set(blockId, noTextProviderBlocks.has(blockId) ? "no-text" : "provider-skipped");
        const backfillSelection = selectBackfillDetails(blocks, result.entries, batchRuns, [
          ...detectorSkipped.map((item) => item.blockId),
          ...result.skippedBlocks
        ], excludedReasons);
        const likelihood = filterBackfillByLikelihood(loaded.imageData, backfillSelection.blocks);
        const backfillStartedAt = performance.now();
        const backfillPolicy = new BackfillPolicy(likelihood.blocks, backfillStartedAt);
        const backfillCandidates = backfillPolicy.candidates;
        const markBackfillSkipped = (skipped: typeof backfillCandidates): void => {
          if (!skipped.length) return;
          backfillSelection.excluded["backfill-skipped"] = (backfillSelection.excluded["backfill-skipped"] ?? 0) + skipped.length;
          entry.state.skippedReasons = [...(entry.state.skippedReasons ?? []), ...skipped.map(({ id }) => ({ blockId: id, reason: "backfill-skipped" }))];
          result.skippedBlocks = [...new Set([...result.skippedBlocks, ...skipped.map(({ id }) => id)])];
        };
        markBackfillSkipped(backfillPolicy.skipped);
        if (likelihood.skipped.length) backfillSelection.excluded["detector-no-text"] = likelihood.skipped.length;
        entry.state.skippedReasons = [...(entry.state.skippedReasons ?? []), ...likelihood.skipped.map((blockId) => ({ blockId, reason: "detector-no-text" }))];
        result.skippedBlocks = [...new Set([...result.skippedBlocks, ...likelihood.skipped])];
        const backfillUncovered = new Set<number>();
        let consecutiveBackfillFailures = 0;
        let backfillIncomplete = false;
        let backfillAttempted = 0;
        let backfillSucceeded = 0;
        let backfillFailed = 0;
        let backfillLastError: string | null = null;
        const backfillLog: PageState["backfillLog"] = [];
        const remainingBackfillBudget = () => backfillPolicy.requestTimeout(performance.now());
        const backfillSummary: NonNullable<PageState["backfill"]> = {
          candidates: likelihood.blocks.length,
          attempted: 0,
          succeeded: 0,
          failed: 0,
          remaining: 0,
          elapsedMs: 0,
          lastError: null
        };
        entry.state.backfill = backfillSummary;
        entry.state.backfillExcluded = backfillSelection.excluded;
        entry.state.backfillLog = backfillLog;
        publishDebugSnapshot();
        for (let index = 0; index < backfillCandidates.length; index++) {
          const block = backfillCandidates[index];
          const remainingBudget = Math.min(remainingTranslationBudget(), remainingBackfillBudget());
          if (remainingBudget <= 0 || !backfillPolicy.canAttempt(performance.now())) {
            budgetExhausted = true;
            batchFailed = true;
            backfillIncomplete = true;
            markBackfillSkipped(backfillCandidates.slice(index));
            break;
          }
          const backfillPlan: CoveragePlan = {
            coveredBlocks: [],
            skippedBlocks: [],
            uncoveredBlocks: [block.id],
            retryBlocks: [{ ...block, id: 0, sourceId: block.id }]
          };
          const backfillRequest = requestForCoverage(request, backfillPlan, buildContactSheet(loaded.imageData, [block]).dataUrl);
          backfillAttempted++;
          backfillSummary.attempted = backfillAttempted;
          const requestStartedAt = performance.now();
          const requestBytes = dataUrlByteLength(backfillRequest.image.dataUrl);
          let requestStatus: BackfillRequestStatus = "error";
          let requestCacheHit: boolean | null = null;
          let requestRebound = false;
          let requestRebindWarning: "ambiguous-rebind" | undefined;
          try {
            const backfill = await withBatchTimeout(
              (backfillSignal) => translateOnce(backfillRequest, backfillSignal),
              Math.max(1, Math.min(remainingBudget, remainingBackfillBudget() - 100)),
              signal
            );
            const outcome = classifyBackfillResult(backfill, block.id);
            backfillPolicy.recordResult(outcome.covered);
            requestStatus = outcome.status;
            requestCacheHit = backfill.usage?.cacheHit ?? null;
            requestRebound = backfill.usage?.rebound === true;
            requestRebindWarning = backfill.usage?.rebindWarning;
            result = mergeRetryResult(result, backfill, backfillPlan);
            updateCrops(result.entries);
            if (outcome.empty) {
              result.skippedBlocks = [...new Set([...result.skippedBlocks, block.id])];
              entry.state.skippedReasons = [...(entry.state.skippedReasons ?? []), { blockId: block.id, reason: "no-text" }];
              backfillSelection.excluded["no-text"] = (backfillSelection.excluded["no-text"] ?? 0) + 1;
            } else if (!outcome.covered && !backfill.skippedBlocks.includes(block.id)) {
              backfillUncovered.add(block.id);
              consecutiveBackfillFailures++;
              backfillFailed++;
              backfillLastError = "no-coverage";
              batchFailed = true;
            } else {
              if (outcome.covered) backfillSucceeded++;
              consecutiveBackfillFailures = 0;
            }
          } catch (error) {
            // A transport failure interrupts the sequence of provider responses.
            backfillPolicy.recordResult(true);
            backfillLastError = phaseErrorMessage(error);
            requestStatus = isBatchTimeout(error) ? "timeout" : "error";
            if (signal.aborted) throw error;
            if (remainingTranslationBudget() <= 0 && isBatchTimeout(error)) throw new PhaseTimeoutError("translating", translationBudgetMs);
            backfillUncovered.add(block.id);
            consecutiveBackfillFailures++;
            backfillFailed++;
            batchFailed = true;
          } finally {
            backfillLog.push({ blockId: block.id, bytes: requestBytes, ms: Math.round(performance.now() - requestStartedAt), status: requestStatus, cacheHit: requestCacheHit, ...(requestRebound ? { rebound: true } : {}), ...(requestRebindWarning ? { rebindWarning: requestRebindWarning } : {}) });
            if (backfillLog.length > 20) backfillLog.splice(0, backfillLog.length - 20);
            backfillSummary.succeeded = backfillSucceeded;
            backfillSummary.failed = backfillFailed;
            backfillSummary.remaining = backfillUncovered.size;
            backfillSummary.elapsedMs = Math.round(performance.now() - backfillStartedAt);
            backfillSummary.lastError = backfillLastError;
            publishDebugSnapshot();
          }
          if (remainingTranslationBudget() <= 0 || remainingBackfillBudget() <= 0) {
            budgetExhausted = true;
            backfillIncomplete = true;
            markBackfillSkipped(backfillCandidates.slice(index + 1));
            break;
          }
          if (!backfillPolicy.canAttempt(performance.now()) || consecutiveBackfillFailures >= MAX_CONSECUTIVE_BACKFILL_FAILURES) {
            backfillIncomplete = true;
            markBackfillSkipped(backfillCandidates.slice(index + 1));
            break;
          }
        }
        backfillSummary.elapsedMs = Math.round(performance.now() - backfillStartedAt);
        const coveredBlockIds = new Set(result.entries.map((entry) => entry.blockId));
        const finalCoverage = planCoverage(providerBlocks, result.entries, result.skippedBlocks, result.uncoveredBlocks);
        const unresolved = [...new Set([...timedOutBlocks, ...finalCoverage.uncoveredBlocks, ...backfillUncovered, ...budgetUncovered])]
          .filter((id) => !coveredBlockIds.has(id) && !result.skippedBlocks.includes(id))
          .sort((left, right) => left - right);
        const warnings = [...new Set([result.warning, batchFailed || backfillIncomplete || budgetExhausted ? "partial-coverage" : undefined]
          .filter(Boolean)
          .flatMap((warning) => String(warning).split("; ").filter(Boolean)))];
        result = {
          ...result,
          skippedBlocks: result.skippedBlocks.filter((id) => !coveredBlockIds.has(id)),
          uncoveredBlocks: unresolved,
          warning: warnings.length ? [...new Set(warnings)].join("; ") : undefined
        };
        backfillSummary.attempted = backfillAttempted;
        backfillSummary.succeeded = backfillSucceeded;
        backfillSummary.failed = backfillFailed;
        backfillSummary.remaining = unresolved.length;
        backfillSummary.lastError = backfillLastError;
        entry.state.backfill = backfillSummary;
        return result;
      }, translationBudgetMs, request.requestId);
      assertCurrentEntry(entry, generation);
      updateCrops(providerResult.entries);
      // Promote actual crop transcripts to confirmed sources. A confirmed
      // source cannot be dropped by skip flags, empty replies or timeouts.
      for (const block of blocks) {
        const transcript = providerResult.entries.find(item => item.blockId === block.id)?.sourceText
          || providerResult.skippedSources?.[block.id];
        if (transcript?.trim()) block.sourceText = transcript;
      }
      const required = blocks.filter(block => block.sourceText.trim() && !isCreditLine(block));
      const unresolved = planCoverage(required, entry.state.entries, []).uncoveredBlocks;
      entry.state.uncoveredBlocks = unresolved;
      if (Date.now() >= translationDeadline) throw new PhaseTimeoutError("translating", translationBudgetMs);
      if (unresolved.length || !required.length) throw new RegionCoverageError("Missing translation regions: " + unresolved.join(","));
      const reviewed = reviewPageLanguage(entry.state.entries, request.targetLang, request.glossary);
      entry.state.entries = reviewed.entries;
      const terms = reviewed.terms;
      const draw = () => host.renderTranslation(entry.state.pageId, entry.element, getImageGeometry(entry.element),
        loaded.imageData, blocks, entry.state.entries, providerResult.skippedBlocks, art.protectedRects, terms, creditRects);
      const renderingBudgetMs = Math.max(1, (translationDeadline + TRANSLATION_TERMINAL_GRACE_MS - WATCHDOG_GRACE_MS) - Date.now());
      const renderingTimeoutMs = Math.min(
        Math.max(phaseTimeoutMs("rendering"), Math.min(120_000, entry.state.entries.length * 2_000)),
        renderingBudgetMs
      );
      enterPhase(entry, "rendering", renderingTimeoutMs);
      refreshButton(entry);
      const rendered = await withPhaseWatchdog(entry, "rendering", async () => {
        // Canvas pixels cannot reflow after a font swap. Wait only for our two
        // packaged faces, with a bounded fallback to the system font stack.
        if (document.fonts) {
          await withBatchTimeout(() => Promise.allSettled([
            document.fonts.load('400 16px "Manga Lens Noto Sans SC"', "字"),
            document.fonts.load('400 16px "Manga Lens Noto Serif SC"', "字")
          ]), Math.min(1000, renderingTimeoutMs / 4)).catch(() => undefined);
          assertCurrentEntry(entry, generation);
        }
        assertCurrentEntry(entry, generation);
        return draw();
      }, renderingTimeoutMs);
      assertCurrentEntry(entry, generation);
      entry.state.entries = rendered.entries;
      const notPainted = planCoverage(required, rendered.entries, []).uncoveredBlocks;
      if (notPainted.length) {
        host.clearPage(entry.state.pageId);
        entry.state.uncoveredBlocks = notPainted;
        throw new RegionCoverageError("Unplaced translation regions: " + notPainted.join(","));
      }
      entry.state.cached = providerResult.cached && !entry.state.pageVision?.added && !entry.state.pageVision?.backfilled;
      entry.state.warning = [entry.state.warning, providerResult.warning].filter(Boolean).join("; ") || undefined;
      entry.state.uncoveredBlocks = [...(providerResult.uncoveredBlocks ?? [])];
      const existingSkipReasons = new Set((entry.state.skippedReasons ?? []).map((item) => item.blockId));
      const noTextProviderBlocks = parseNoTextProviderBlocks(providerResult.warning);
      const providerSkipped = providerResult.skippedBlocks.filter((blockId) => !existingSkipReasons.has(blockId)).map((blockId) => ({ blockId, reason: noTextProviderBlocks.has(blockId) ? "no-text" : "provider-skipped" }));
      const uncovered = entry.state.uncoveredBlocks.map((blockId) => ({ blockId, reason: "uncovered-provider" }));
      entry.state.skippedReasons = [...(entry.state.skippedReasons ?? []), ...providerSkipped, ...uncovered, ...rendered.skippedBlocks];
      publishCoverage(entry, result.blocks);
      entry.state.providerMs = performance.now() - providerStarted;
      entry.state.renderPass = rendered.renderPass;
      entry.state.parentPlates = rendered.parentPlates;
      entry.state.maskPlates = rendered.maskPlates;
      entry.state.rectPlates = rendered.rectPlates;
      entry.state.forcedPlates = rendered.forcedPlates;
      entry.state.finalFallbacks = rendered.finalFallbacks;
      entry.state.orphanGroups = rendered.orphanGroups;
      entry.state.renderMs = rendered.renderMs;
      entry.state.renderGroups = rendered.groups;
        entry.state.renderStages = rendered.stageTimings;
      entry.state.phase = "ready";
      entry.phase = "ready";
      entry.state.showingTranslation = true;
      entry.state.errors = [];
      entry.state.updatedAt = Date.now();
      host.clearDebug();
      refreshButton(entry);
      publishDebugSnapshot();
      return entry.state.pageId;
    });
  } catch (error) {
    const rawMessage = phaseErrorMessage(error);
    if (attempt && scanner.entries.get(entry.element) === entry && entry.state.blocks === attempt.regions) {
      // Watchdog and failure boundary can each advance generation. Check this
      // attempt's regions instead, and never credit crops that were never drawn.
      publishCoverage(entry, attempt.detected, /timeout|exceeded/i.test(rawMessage) ? "translation-timeout" : "translation-failed");
    }
    const staleElement = !entry.element.isConnected || /Image left the document|STALE_ELEMENT/i.test(rawMessage);
    const message = staleElement ? STALE_ELEMENT_ERROR : rawMessage;
    recordTranslationFailure(entry, "failed", message);
    if (error instanceof RegionCoverageError) throw error;
    throw new Error(message);
  } finally {
    if (entry.phase === "detecting" || entry.phase === "translating" || entry.phase === "rendering") {
      recordTranslationFailure(entry, "failed", entry.state.errors[0] ?? "Translation failed");
    }
  }
}

/** The source or layout needs correction; only an explicit retry should resubmit it. */
class RegionCoverageError extends Error {
  readonly retryable = false;
}

function toggleEntry(pageId: string): void {
  const entry = scanner.getEntries().find((candidate) => candidate.state.pageId === pageId);
  if (!entry || entry.state.phase !== "ready") return;
  entry.state.showingTranslation = !entry.state.showingTranslation;
  host.setTranslationVisible(pageId, entry.state.showingTranslation);
  refreshButton(entry);
  publishDebugSnapshot();
}

function refreshButton(entry: ImageEntry): void {
  const button = buttons.get(entry.state.pageId);
  if (button) host.updateButton(button, entry);
}

function metrics(): MetricsReport {
  return {
    version: "0.3.0",
    provider: settings.provider,
    targetLang: settings.targetLang,
    scannerSweeps: scanner.scannerSweeps,
    scannerMissed: scanner.scannerMissed,
    pages: scanner.getEntries().map((entry) => {
      const blockById = new Map(entry.state.blocks.map((block) => [block.id, block]));
      return {
        pageId: entry.state.pageId,
        imageUrl: entry.state.imageUrl,
        natural: entry.state.natural,
        phase: entry.state.phase,
        autoQueued: entry.state.autoQueued,
        autoAttempts: entry.state.autoAttempts,
        watchdogPhase: entry.state.watchdogPhase,
        watchdogStartedAt: entry.state.watchdogStartedAt,
        watchdogDeadline: entry.state.watchdogDeadline,
        watchdogAgeMs: entry.state.watchdogAgeMs,
        watchdogTicks: entry.state.watchdogTicks,
        watchdogTickCount: entry.state.watchdogTickCount,
         translationStartedAt: entry.state.translationStartedAt,
         translationDeadline: entry.state.translationDeadline,
         deadlineBreaches: entry.state.deadlineBreaches,
         phaseReentries: entry.state.phaseReentries,
        detectMs: entry.state.detectMs ?? 0,
        providerMs: entry.state.providerMs ?? 0,
        providerConcurrencyPeak: entry.state.providerConcurrencyPeak,
        singleBlockRetries: entry.state.singleBlockRetries,
        pageVision: entry.state.pageVision,
         renderPass: entry.state.renderPass,
        parentPlates: entry.state.parentPlates,
        maskPlates: entry.state.maskPlates,
        artRejected: entry.state.artRejected,
        rectPlates: entry.state.rectPlates,
        forcedPlates: entry.state.forcedPlates,
        finalFallbacks: entry.state.finalFallbacks,
        orphanGroups: entry.state.orphanGroups,
        renderMs: entry.state.renderMs ?? 0,
         renderStages: entry.state.renderStages ? { ...entry.state.renderStages } : undefined,
        renderGroups: entry.state.renderGroups ? structuredClone(entry.state.renderGroups) : undefined,
        cached: entry.state.cached,
        blocks: entry.state.blocks.map((block) => ({ id: block.id, x: block.rect.x, y: block.rect.y, w: block.rect.w, h: block.rect.h, inv: block.inverted })),
        entries: entry.state.entries.map((item) => {
          const block = blockById.get(item.blockId);
          const blockRect = block?.rect ?? item.textRect;
          return {
            id: item.id,
            blockId: item.blockId,
            sourceText: item.sourceText,
            translatedText: item.translatedText,
            status: item.status,
            block: [blockRect.x, blockRect.y, blockRect.w, blockRect.h],
            textRect: [item.textRect.x, item.textRect.y, item.textRect.w, item.textRect.h],
            overflow: item.overflow,
            residualPct: item.residualPct ?? 0,
            outsideChangedPx: item.outsideChangedPx ?? 0,
            fontSize: item.style.fontSize,
            style: { orientation: item.style.orientation, color: item.style.color, fill: item.style.fill === "transparent" ? "transparent" : item.style.fill, outline: item.style.outline, weight: item.style.weight, fontFamily: item.style.fontFamily, fontSize: item.style.fontSize, lineCount: item.style.lineCount }
          };
        }),
        errors: [...entry.state.errors],
        skippedReasons: entry.state.skippedReasons ? [...entry.state.skippedReasons] : [],
         uncoveredBlocks: entry.state.uncoveredBlocks ? [...entry.state.uncoveredBlocks] : [],
         backfill: entry.state.backfill ? { ...entry.state.backfill } : undefined,
         backfillExcluded: { ...entry.state.backfillExcluded },
         backfillLog: entry.state.backfillLog.map((item) => ({ ...item }))
      };
    }),
    consoleErrors: []
  };
}

const debugApi: MangaLensDebug = {
  version: "0.3.0",
  translateImage: (index) => {
    const entry = scanner.getEntries()[index];
    return entry ? translateEntry(entry) : Promise.reject(new Error("Image index not found"));
  },
  getState: () => ({ pages: scanner.getEntries().map((entry) => cloneState(entry.state)), autoQueue: autoQueue.size, scannerSweeps: scanner.scannerSweeps, scannerMissed: scanner.scannerMissed }),
  toggle: toggleEntry,
  metrics
};

function installDebugBridge(): void {
  if (settings.debug && !debugListenerInstalled) {
    window.addEventListener("message", handleMainWorldMessage);
    debugListenerInstalled = true;
  } else if (!settings.debug && debugListenerInstalled) {
    window.removeEventListener("message", handleMainWorldMessage);
    debugListenerInstalled = false;
  }
  postConfig();
  scheduleDebugSnapshot();
}

function postConfig(): void { window.postMessage({ channel: DEBUG_CHANNEL, kind: "CONFIG", debug: settings.debug === true }, "*"); }

function handleMainWorldMessage(event: MessageEvent): void {
  if (event.source !== window || !event.data || event.data.channel !== DEBUG_CHANNEL) return;
  if (event.data.kind === "HELLO") { postConfig(); publishDebugSnapshot(); return; }
  handleMainWorldRequest(event);
}

function handleMainWorldRequest(event: MessageEvent): void {
  if (!settings.debug || event.source !== window || !event.data || event.data.channel !== DEBUG_CHANNEL || event.data.kind !== "REQUEST") return;
  const message = event.data as { requestId?: unknown; method?: unknown; args?: unknown[] };
  if (typeof message.requestId !== "string" || !Array.isArray(message.args)) return;
  const args = message.args;
  const requestId = message.requestId;
  const send = (ok: boolean, value?: unknown, error?: string) => window.postMessage({ channel: DEBUG_CHANNEL, kind: "RESPONSE", requestId, ok, value, error }, "*");
  void (async () => {
    try {
      if (message.method === "translateImage" && typeof args[0] === "number") send(true, await debugApi.translateImage(args[0]));
      else if (message.method === "toggle" && typeof args[0] === "string") { debugApi.toggle(args[0]); send(true, undefined); }
      else throw new Error("Invalid debug method");
      publishDebugSnapshot();
    } catch (error) {
      send(false, undefined, error instanceof Error ? error.message : "Debug request failed");
      publishDebugSnapshot();
    }
  })();
}

function scheduleDebugSnapshot(): void {
  if (!settings.debug || debugSnapshotTimer !== undefined) return;
  debugSnapshotTimer = window.setTimeout(() => {
    debugSnapshotTimer = undefined;
    if (settings.debug) publishDebugSnapshotNow();
  }, 32);
}
function publishDebugSnapshot(): void { scheduleDebugSnapshot(); }
function publishDebugSnapshotNow(): void { window.postMessage({ channel: DEBUG_CHANNEL, kind: "SNAPSHOT", snapshot: { state: { pages: scanner.getEntries().map((entry) => cloneState(entry.state)), autoQueue: autoQueue.size, scannerSweeps: scanner.scannerSweeps, scannerMissed: scanner.scannerMissed }, metrics: metrics() } }, "*"); }
function cloneState(state: PageState): PageState {
  return typeof structuredClone === "function"
    ? structuredClone(state)
    : { ...state, blocks: [...state.blocks], entries: [...state.entries], errors: [...state.errors], backfillExcluded: { ...state.backfillExcluded }, backfillLog: state.backfillLog.map((item) => ({ ...item })), rawProviderResponses: [...(state.rawProviderResponses ?? [])] };
}

function dataUrlByteLength(dataUrl: string): number {
  const separator = dataUrl.indexOf(",");
  if (separator < 0) return new TextEncoder().encode(dataUrl).byteLength;
  const header = dataUrl.slice(0, separator);
  const payload = dataUrl.slice(separator + 1);
  if (/;base64$/i.test(header)) {
    const normalized = payload.replace(/\s/g, "");
    return Math.max(0, Math.floor(normalized.length * 3 / 4) - (normalized.endsWith("==") ? 2 : normalized.endsWith("=") ? 1 : 0));
  }
  try { return new TextEncoder().encode(decodeURIComponent(payload)).byteLength; } catch { return new TextEncoder().encode(payload).byteLength; }
}


function plausibleResultReason(value: unknown, request: ProviderRequest): string | undefined {
  if (!value || typeof value !== "object") return "result-not-object";
  const result = value as ProviderResult;
  if (result.requestId !== request.requestId) return "requestId-mismatch";
  if (result.pageId !== request.pageId) return "pageId-mismatch";
  if (!Array.isArray(result.entries)) return "entries-missing";
  if (!Array.isArray(result.skippedBlocks)) return "skipped-missing";
  if (!Array.isArray(result.uncoveredBlocks)) return "uncovered-missing";
  const known = new Set(request.blocks.map((block) => block.id));
  for (const entry of result.entries) if (!Number.isInteger(entry.blockId) || !known.has(entry.blockId)) return `block-unknown:${String(entry.blockId)}`;
  for (const id of result.skippedBlocks) if (!known.has(id)) return `skipped-unknown:${String(id)}`;
  for (const id of result.uncoveredBlocks) if (!known.has(id)) return `uncovered-unknown:${String(id)}`;
  return undefined;
}

function parseNoTextProviderBlocks(warning: string | undefined): Set<number> {
  const match = warning?.match(/(?:^|;\s*)no-text:([0-9,]+)/u);
  if (!match) return new Set();
  return new Set(match[1].split(",").map(Number).filter((id) => Number.isInteger(id) && id >= 0));
}

function isBatchTimeout(error: unknown): boolean {
  if (error instanceof BatchTimeoutError) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /BATCH_TIMEOUT|batch-timeout|timed out|timeout/i.test(message);
}
