export type ProviderKind = "bridge" | "openai";
export const DEFAULT_OPENAI_MODEL = "gpt-6.2-sol";
export const OPENAI_MODEL_FALLBACK = "gpt-6.1-sol";

export function normalizeOpenAIModel(value: unknown): string {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : DEFAULT_OPENAI_MODEL;
}
export type Orientation = "h" | "v" | "mixed" | "unknown";
export type TextAlign = "left" | "center" | "right";
export type PagePhase = "idle" | "detecting" | "translating" | "rendering" | "ready" | "failed" | "stale";
export type MaskEncoding = "rle-u8" | "png-alpha" | "none";

export interface Rect { x: number; y: number; w: number; h: number; }
export interface NaturalSize { width: number; height: number; }
export interface SourceIdentity { url: string; natural: NaturalSize; contentHash: string; }
export interface GlossaryEntry { from: string; to: string; }

export interface ProviderConfigBase {
  id: string;
  batchSize: number;
  /** Legacy provider concurrency name retained for stored settings compatibility. */
  concurrency?: number;
  /** Maximum number of provider batches in flight for one page. */
  batchConcurrency?: number;
  maxTextLength: number;
  timeoutMs: number;
  batchTimeoutMs?: number;
  /** Absolute wall-clock budget shared by provider batches, retries, and backfill. */
  translateBudgetMs?: number;
  enabled: boolean;
}
export interface BridgeProviderConfig extends ProviderConfigBase {
  kind: "bridge";
  baseUrl?: string;
  /** Kept for S1 config compatibility; the browser adapter never executes it. */
  command?: string;
}
export interface OpenAIProviderConfig extends ProviderConfigBase {
  kind: "openai";
  baseUrl?: string;
  /** S1 used endpoint; readers accept it while settings migrate to baseUrl. */
  endpoint?: string;
  model: string;
  /** Accepted only at the storage boundary and never placed in requests or metrics. */
  apiKey?: string;
}
export type ProviderConfig = BridgeProviderConfig | OpenAIProviderConfig;

export interface ScannerSettings {
  enabled: boolean;
  imageTranslationEnabled: boolean;
  autoTranslate: boolean;
  pageVisionFallback: boolean;
  debug: boolean;
  targetLang: string;
  provider: ProviderKind;
  sourceLang: string;
  buttonEnabled: boolean;
  contextMenuEnabled: boolean;
  detectorVersion: string;
  styleVersion: string;
  glossaryIdentity: string;
  glossary: GlossaryEntry[];
  bridgeUrl: string;
  openaiBaseUrl: string;
  openaiModel: string;
  openaiApiKey?: string;
  providerConfig: ProviderConfig;
}

export const DEFAULT_SETTINGS: ScannerSettings = {
  enabled: false,
  imageTranslationEnabled: true,
  autoTranslate: true,
  pageVisionFallback: true,
  debug: false,
  targetLang: "zh-CN",
  provider: "bridge",
  sourceLang: "auto",
  buttonEnabled: true,
  contextMenuEnabled: true,
  detectorVersion: "s1-prep-v1",
  styleVersion: "s2-default",
  glossaryIdentity: "default",
  glossary: [
    { from: "Kawamoto", to: "川本" },
    { from: "Nikaidou Harunobu", to: "二海堂晴信" },
    { from: "Nikaidou", to: "二海堂" },
    { from: "Nikai-dou", to: "二海堂" },
    { from: "Umino Chica", to: "羽海野千花" },
    { from: "Senzaki", to: "先崎学" },
    { from: "9-dan", to: "九段" },
    { from: "3-Gatsu no Lion", to: "三月的狮子" },
    { from: "Chapter", to: "话" },
    { from: "Hourai", to: "蓬莱" },
    { from: "Madoka", to: "小圆" },
    { from: "Kasumi Yasuda", to: "安田佳澄" }
  ],
  bridgeUrl: "http://127.0.0.1:8787",
  openaiBaseUrl: "https://api.openai.com/v1",
  openaiModel: DEFAULT_OPENAI_MODEL,
  providerConfig: {
    kind: "bridge",
    id: "bridge",
    baseUrl: "http://127.0.0.1:8787",
    command: "codex",
    batchSize: 1,
    concurrency: 1,
    batchConcurrency: 1,
    maxTextLength: 12_000,
    timeoutMs: 180_000,
    batchTimeoutMs: 60_000,
    translateBudgetMs: 210_000,
    enabled: true
  }
};

export interface StrokeMaskRef {
  bounds: Rect;
  encoding: MaskEncoding;
  data?: string;
  threshold: number;
  dilationPx: number;
}

export interface TextBlock {
  id: number;
  source?: "bubble" | "vision";
  forcePlate?: boolean;
  rect: Rect;
  /** Detector/refinement geometry used for grouping and layout. */
  layoutRect?: Rect;
  /** Stable text anchor geometry; erase expansion must never replace it. */
  anchorRect?: Rect;
  /** Ink-expanded geometry used only by the erase and residual paths. */
  eraseRect?: Rect;
  normalizedBox: [number, number, number, number];
  orientation: Orientation;
  sourceText: string;
  sourceLines: string[];
  strokeMask: StrokeMaskRef;
  foreground: string;
  background: string | "transparent";
  confidence: number;
  /** Interior dark-pixel fraction for recovered white bubbles. */
  textLikelihood?: number;
  inverted: boolean;
  lineCount: number;
  manual: boolean;
}

export interface EntryStyle {
  orientation: "h" | "v";
  color: string;
  fill: string | "transparent";
  outline: number;
  outlineColor?: string;
  shadow?: number;
  shadowColor?: string;
  weight: 300 | 400 | 500 | 600 | 700 | 800;
  fontFamily: "sans" | "serif" | "rounded" | "handwritten" | "condensed" | "system";
  fontSize: number;
  lineHeight: number;
  align: TextAlign;
  lineCount: number;
  slant?: number;
  inferred: boolean;
}

export interface TranslationEntry {
  id: number;
  blockId: number;
  sourceText: string;
  translatedText: string;
  lines?: string[];
  textRect: Rect;
  style: EntryStyle;
  confidence: number;
  overflow: boolean;
  residualPct?: number;
  postEraseResidual?: number;
  postEraseResidualPixels?: number;
  outsideChangedPx?: number;
  status: "translated" | "skipped" | "failed";
  warning?: string;
}

export interface ProviderRequest {
  version: "1";
  requestId: string;
  pageId: string;
  provider: ProviderKind;
  sourceLang: string;
  targetLang: "zh-CN" | string;
  /** S2 cache identity extensions. They are optional for S1 wire compatibility. */
  sourceIdentity?: string;
  generation?: number;
  detectorVersion?: string;
  styleVersion?: string;
  image: { dataUrl: string; width: number; height: number; sha256?: string };
  blocks: TextBlock[];
  glossary?: GlossaryEntry[];
  /** Bounded same-page transcript for resolving ambiguous words in a crop. */
  pageContext?: string;
  styleHints: { preserveLineCount: boolean; allowedOrientations: Array<"h" | "v">; maxFontSize: number; minFontSize: number };
  attempt: number;
  /** Skip reading a cached result while still allowing a successful response to be stored. */
  skipCache?: boolean;
  singleBlockRetry?: boolean;
}

export interface ProviderResult {
  version: "1";
  requestId: string;
  pageId: string;
  provider: ProviderKind;
  targetLang: string;
  cached: boolean;
  entries: TranslationEntry[];
  skippedBlocks: number[];
  skippedSources?: Record<number, string>;
  /** Blocks the provider did not cover and that still need retry or explicit metrics. */
  uncoveredBlocks: number[];
  warning?: string;
  usage?: { inputTokens?: number; outputTokens?: number; elapsedMs: number; cacheHit?: boolean; rebound?: boolean; rebindWarning?: "ambiguous-rebind"; rawResponse?: string };
}

export interface SkippedBlockReason { blockId: number; reason: string; }
export type BackfillRequestStatus = "ok" | "no-text" | "timeout" | "error";
export interface BackfillStats {
  candidates: number;
  attempted: number;
  succeeded: number;
  failed: number;
  remaining: number;
  elapsedMs: number;
  lastError: string | null;
}
export interface BackfillLogEntry { blockId: number; bytes: number; ms: number; status: BackfillRequestStatus; cacheHit: boolean | null; rebound?: boolean; rebindWarning?: "ambiguous-rebind"; }
export interface EraseStageTimings { maskBuild: number; perGroupErase: number; halo: number; residual: number; }
export interface RenderStageTimings { postDetect: number; grouping: number; erase: number; typeset: number; draw: number; eraseStages?: EraseStageTimings; }
export interface RenderGroupDebug { blockIds: number[]; anchorRect: Rect; entries: Array<{ entryId: number; blockId: number; textRect: Rect }>; }
export interface PageVisionStats { attempted: number; matched: number; backfilled: number; added: number; }
export interface PageState {
  pageVision?: PageVisionStats;
  pageId: string;
  imageUrl: string;
  sourceIdentity: string;
  natural: [number, number];
  phase: PagePhase;
  autoQueued: boolean;
  autoAttempts: number;
  generation: number;
  provider: ProviderKind;
  targetLang: string;
  blocks: TextBlock[];
  entries: TranslationEntry[];
  showingTranslation: boolean;
  errors: string[];
  updatedAt: number;
  watchdogPhase?: "detecting" | "translating" | "rendering";
  watchdogStartedAt?: number;
  watchdogDeadline?: number;
  watchdogAgeMs?: number;
  watchdogTicks?: number;
  watchdogTickCount?: number;
  translationStartedAt?: number;
  translationDeadline?: number;
  deadlineBreaches?: number;
  phaseReentries?: number;
  detectMs?: number;
  providerMs?: number;
  providerConcurrencyPeak?: number;
  singleBlockRetries?: { attempted: number; succeeded: number };
  renderPass: number;
  parentPlates: number;
  artRejected: number;
  maskPlates: number;
  rectPlates: number;
  forcedPlates: number;
  finalFallbacks: number;
  orphanGroups: number;
  renderMs?: number;
  renderStages?: RenderStageTimings;
  renderGroups?: RenderGroupDebug[];
  cached?: boolean;
  warning?: string;
  skippedRegions?: number[];
  skippedReasons?: SkippedBlockReason[];
  uncoveredBlocks?: number[];
  backfill?: BackfillStats;
  backfillExcluded: Record<string, number>;
  backfillLog: BackfillLogEntry[];
  rawProviderResponses?: string[];
}

export interface MetricsReport {
  version: string;
  provider: ProviderKind;
  targetLang: string;
  scannerSweeps: number;
  scannerMissed: number;
  pages: Array<{
    pageVision?: PageVisionStats;
    pageId: string;
    imageUrl: string;
    natural: [number, number];
    phase: PagePhase;
    autoQueued?: boolean;
    autoAttempts?: number;
    watchdogPhase?: "detecting" | "translating" | "rendering";
    watchdogStartedAt?: number;
    watchdogDeadline?: number;
    watchdogAgeMs?: number;
    watchdogTicks?: number;
    watchdogTickCount?: number;
    translationStartedAt?: number;
    translationDeadline?: number;
    deadlineBreaches?: number;
    phaseReentries?: number;
    detectMs: number;
    providerMs: number;
    providerConcurrencyPeak?: number;
    singleBlockRetries?: { attempted: number; succeeded: number };
    renderMs: number;
    parentPlates: number;
    artRejected: number;
    maskPlates: number;
    rectPlates: number;
    forcedPlates: number;
    finalFallbacks: number;
    orphanGroups: number;
    renderStages?: RenderStageTimings;
    renderGroups?: RenderGroupDebug[];
    cached?: boolean;
    blocks: Array<{ id: number; x: number; y: number; w: number; h: number; inv: boolean }>;
    entries: Array<{ id: number; blockId: number; sourceText: string; translatedText: string; status: TranslationEntry["status"]; block: [number, number, number, number]; textRect: [number, number, number, number]; overflow: boolean; residualPct: number; outsideChangedPx: number; fontSize: number; style: { orientation: "h" | "v"; color: string; fill: string; outline: number; weight: number; fontFamily: EntryStyle["fontFamily"]; fontSize: number; lineCount: number } }>;
    errors: string[];
    skippedReasons?: SkippedBlockReason[];
    uncoveredBlocks?: number[];
    backfill?: BackfillStats;
    backfillExcluded: Record<string, number>;
    backfillLog: BackfillLogEntry[];
  }>;
  consoleErrors: string[];
}

export interface LoadImagePayload { url: string; }
export interface LoadImageResult { dataUrl: string; width: number; height: number; contentType: string; }
export interface DetectOptions { scale?: number; maxDetectionPixels?: number; timeoutMs?: number; }
export interface DetectImagePayload { width: number; height: number; data: ArrayBuffer; options: DetectOptions; }

export type ErrorCode = "INVALID_MESSAGE" | "IMAGE_TOO_LARGE" | "UNSUPPORTED_VERSION" | "NOT_FOUND" | "STALE" | "IMAGE_UNREADABLE" | "DETECT_TIMEOUT" | "DETECT_UNAVAILABLE" | "DETECT_WORKER_UNAVAILABLE" | "DETECT_WORKER_ERROR" | "PROVIDER_TIMEOUT" | "PROVIDER_REJECTED" | "SCHEMA_INVALID" | "RENDER_FAILED";
type PageVisionPayload =
  | { kind: "page-vision"; provider?: ProviderKind; prompt: string; image_url: { url: string } }
  | { kind?: never; dataUrl: string }; // Content scripts loaded before the update.
export type MLMessage =
  | { type: "ML_RECOGNIZE"; version: "1"; requestId: string; payload: { dataUrl: string } }
  | { type: "ML_PAGE_VISION"; version: "1"; requestId: string; payload: PageVisionPayload }
  | { type: "ML_GET_SETTINGS"; version: "1"; requestId: string }
  | { type: "ML_LOAD_IMAGE"; version: "1"; requestId: string; payload: LoadImagePayload }
  | { type: "ML_DETECT_IMAGE"; version: "1"; requestId: string; payload: DetectImagePayload }
  | { type: "ML_TRANSLATE_IMAGE"; version: "1"; requestId: string; payload: ProviderRequest }
  | { type: "ML_CANCEL_TRANSLATE_IMAGE"; version: "1"; requestId: string }
  | { type: "ML_RETRY_IMAGE"; version: "1"; requestId: string; payload: { pageId: string; phase?: PagePhase } }
  | { type: "ML_TOGGLE_IMAGE"; version: "1"; requestId: string; payload: { pageId: string; show: boolean } }
  | { type: "ML_GET_STATE"; version: "1"; requestId: string }
  | { type: "ML_GET_METRICS"; version: "1"; requestId: string };
export type MLResponse<T> =
  | { ok: true; type: "ML_RESULT"; version: "1"; requestId: string; payload: T }
  | { ok: false; type: "ML_ERROR"; version: "1"; requestId: string; error: { code: ErrorCode; message: string; retryable: boolean } };

export interface MangaLensDebug {
  version: string;
  translateImage(index: number): Promise<string>;
  getState(): { pages: PageState[]; autoQueue: number; scannerSweeps: number; scannerMissed: number };
  toggle(pageId: string): void;
  metrics(): MetricsReport;
}

declare global { interface Window { __mangaLens?: MangaLensDebug; } }

export const PROTOCOL_VERSION = "1" as const;
