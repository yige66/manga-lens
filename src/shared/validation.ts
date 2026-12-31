import type { ErrorCode, MLMessage, MLResponse, NaturalSize, PagePhase, ProviderConfig, ProviderRequest, ProviderResult, Rect, TextBlock, TranslationEntry } from "./contracts.js";
import { MAX_TRANSLATE_BUDGET_MS, MIN_TRANSLATE_BUDGET_MS } from "./provider-timeouts.js";
import { DEFAULT_SETTINGS } from "./contracts.js";

export function normalizeEnabled(value: unknown): boolean {
  return typeof value === "boolean" ? value : DEFAULT_SETTINGS.enabled;
}

/** Legacy language names and unknown codes are user data. Keep their spelling and spacing. */
export function normalizeTargetLang(value: unknown): string {
  return typeof value === "string" && value.trim() ? value : DEFAULT_SETTINGS.targetLang;
}

export const MAX_GLOSSARY_ENTRIES = 256;
export const MAX_TERM_LENGTH = 256;
export const MAX_IMAGE_EDGE = 4096;
export const MAX_IMAGE_PIXELS = 16_000_000;
export const MAX_TEXT_UNITS = 12_000;

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const safeId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\u0000\r\n]/.test(value);
const own = (value: unknown, key: string): unknown => typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;

export function isRect(value: unknown): value is Rect {
  if (!value || typeof value !== "object") return false;
  const rect = value as Rect;
  return [rect.x, rect.y, rect.w, rect.h].every(finite) && rect.x >= 0 && rect.y >= 0 && rect.w >= 1 && rect.h >= 1;
}

export function isNaturalSize(value: unknown): value is NaturalSize {
  return !!value && typeof value === "object" && Number.isInteger((value as NaturalSize).width) && Number.isInteger((value as NaturalSize).height) && (value as NaturalSize).width > 0 && (value as NaturalSize).height > 0;
}

export function validateTextBlock(value: unknown, natural: NaturalSize): value is TextBlock {
  if (!value || typeof value !== "object" || !isRect((value as TextBlock).rect)) return false;
  const block = value as TextBlock;
  const r = block.rect;
  if (r.x + r.w > natural.width + 1 || r.y + r.h > natural.height + 1) return false;
  if (!Array.isArray(block.normalizedBox) || block.normalizedBox.length !== 4 || !block.normalizedBox.every((v) => finite(v) && v >= 0 && v <= 1000)) return false;
  if (!Number.isInteger(block.id) || block.id < 0 || typeof block.sourceText !== "string" || block.sourceText.length > MAX_TEXT_UNITS) return false;
  if (!Array.isArray(block.sourceLines) || !Number.isInteger(block.lineCount) || block.lineCount < 1 || block.confidence < 0 || block.confidence > 1 || !finite(block.confidence)) return false;
  if (!block.strokeMask || !isRect(block.strokeMask.bounds)) return false;
  const mask = block.strokeMask.bounds;
  if (mask.x < r.x - 1 || mask.y < r.y - 1 || mask.x + mask.w > r.x + r.w + 1 || mask.y + mask.h > r.y + r.h + 1) return false;
  if (!["h", "v", "mixed", "unknown"].includes(block.orientation)) return false;
  return typeof block.foreground === "string" && (typeof block.background === "string") && typeof block.inverted === "boolean" && typeof block.manual === "boolean";
}

export function validateTranslationEntry(value: unknown, blocks: TextBlock[], natural: NaturalSize): value is TranslationEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as TranslationEntry;
  const block = blocks.find((candidate) => candidate.id === entry.blockId);
  if (!block || !Number.isInteger(entry.id) || entry.id < 0 || !Number.isInteger(entry.blockId) || typeof entry.sourceText !== "string" || typeof entry.translatedText !== "string" || entry.translatedText.length > MAX_TEXT_UNITS) return false;
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(entry.translatedText) || /```/.test(entry.translatedText)) return false;
  if (!isRect(entry.textRect) || entry.textRect.x < block.rect.x - 1 || entry.textRect.y < block.rect.y - 1 || entry.textRect.x + entry.textRect.w > block.rect.x + block.rect.w + 1 || entry.textRect.y + entry.textRect.h > block.rect.y + block.rect.h + 1) return false;
  if (entry.textRect.x + entry.textRect.w > natural.width + 1 || entry.textRect.y + entry.textRect.h > natural.height + 1) return false;
  if (entry.lines !== undefined && (!Array.isArray(entry.lines) || !entry.lines.every((line) => typeof line === "string" && line.length <= MAX_TEXT_UNITS))) return false;
  if (!entry.style || !finite(entry.style.fontSize) || !finite(entry.style.lineHeight) || !finite(entry.style.outline) || (entry.style.slant !== undefined && !finite(entry.style.slant)) || entry.style.fontSize < 0 || entry.style.lineHeight < 0 || entry.style.outline < 0) return false;
  return entry.status === "translated" || entry.status === "skipped" || entry.status === "failed";
}

export function validateProviderRequest(value: unknown): value is ProviderRequest {
  if (!value || typeof value !== "object") return false;
  const request = value as ProviderRequest;
  const image = request.image;
  if (request.version !== "1" || !safeId(request.requestId) || !safeId(request.pageId) || (request.provider !== "bridge" && request.provider !== "openai") || typeof request.sourceLang !== "string" || request.sourceLang.length > 64 || typeof request.targetLang !== "string" || request.targetLang.length < 1 || request.targetLang.length > 64 || !image || typeof image.dataUrl !== "string" || !/^data:image\/(png|jpeg|webp);base64,/i.test(image.dataUrl) || !Number.isInteger(image.width) || !Number.isInteger(image.height) || image.width < 1 || image.height < 1 || image.width > MAX_IMAGE_EDGE || image.height > MAX_IMAGE_EDGE || image.width * image.height > MAX_IMAGE_PIXELS || !Array.isArray(request.blocks) || request.blocks.length > 512 || !Number.isInteger(request.attempt) || request.attempt < 0 || request.attempt > 2) return false;
  if (request.sourceIdentity !== undefined && !safeId(request.sourceIdentity)) return false;
  if (request.generation !== undefined && (!Number.isInteger(request.generation) || request.generation < 0)) return false;
  if (request.detectorVersion !== undefined && !safeId(request.detectorVersion)) return false;
  if (request.styleVersion !== undefined && !safeId(request.styleVersion)) return false;
  if (request.pageContext !== undefined && (typeof request.pageContext !== "string" || request.pageContext.length > 4096)) return false;
  if (!request.blocks.every((block) => validateTextBlock(block, { width: image.width, height: image.height }))) return false;
  const textLength = request.blocks.reduce((sum, block) => sum + block.sourceText.length, 0);
  if (textLength > MAX_TEXT_UNITS * 4) return false;
  if (!request.styleHints || typeof request.styleHints.preserveLineCount !== "boolean" || !Array.isArray(request.styleHints.allowedOrientations) || !request.styleHints.allowedOrientations.every((value) => value === "h" || value === "v") || !Number.isFinite(request.styleHints.maxFontSize) || !Number.isFinite(request.styleHints.minFontSize)) return false;
  return request.glossary === undefined || Array.isArray(request.glossary) &&
    request.glossary.length <= MAX_GLOSSARY_ENTRIES && request.glossary.every(item =>
      item && typeof item.from === "string" && typeof item.to === "string" &&
      item.from.length <= MAX_TERM_LENGTH && item.to.length <= MAX_TERM_LENGTH);
}

export function validateProviderResult(value: unknown, request: ProviderRequest): value is ProviderResult {
  if (!value || typeof value !== "object") return false;
  const result = value as ProviderResult;
  if (result.version !== "1" || result.requestId !== request.requestId || result.pageId !== request.pageId || result.provider !== request.provider || typeof result.targetLang !== "string" || typeof result.cached !== "boolean" || !Array.isArray(result.entries) || !Array.isArray(result.skippedBlocks) || !Array.isArray(result.uncoveredBlocks)) return false;
  const blockIds = new Set(request.blocks.map((block) => block.id));
  const entryBlockIds = new Set<number>();
  const entryIds = new Set<number>();
  if (!result.entries.every((entry) => !entryIds.has(entry.id) && entryIds.add(entry.id) && !entryBlockIds.has(entry.blockId) && entryBlockIds.add(entry.blockId) && validateTranslationEntry(entry, request.blocks, { width: request.image.width, height: request.image.height }))) return false;
  const skipped = new Set<number>();
  if (!result.skippedBlocks.every((id) => blockIds.has(id) && !skipped.has(id) && skipped.add(id))) return false;
  const uncovered = new Set<number>();
  if (!result.uncoveredBlocks.every((id) => blockIds.has(id) && !uncovered.has(id) && uncovered.add(id) && !entryBlockIds.has(id) && !skipped.has(id))) return false;
  return true;
}

export function filterUnknownProviderIds(result: ProviderResult, request: ProviderRequest): { result: ProviderResult; invalidProviderIds: unknown[] } {
  if (!result || typeof result !== "object" || !Array.isArray(result.entries) || !Array.isArray(result.skippedBlocks)) return { result, invalidProviderIds: [] };
  const known = new Set(request.blocks.map((block) => block.id));
  const isKnownId = (id: unknown): id is number => typeof id === "number" && Number.isInteger(id) && known.has(id);
  const entryBlockIds = result.entries.map((entry) => entry && typeof entry === "object" ? entry.blockId : undefined);
  const invalidProviderIds = [...new Set([...entryBlockIds, ...result.skippedBlocks].filter((blockId) => !isKnownId(blockId)))];
  if (!invalidProviderIds.length) return { result, invalidProviderIds };
  return {
    result: {
      ...result,
      entries: result.entries.filter((entry) => entry && typeof entry === "object" && isKnownId(entry.blockId)),
      skippedBlocks: result.skippedBlocks.filter(isKnownId),
      warning: [result.warning, ...invalidProviderIds.map((id) => `invalid-provider-id:${String(id)}`)].filter(Boolean).join("; ") || undefined
    },
    invalidProviderIds
  };
}

export const filterUnknownProviderEntries = filterUnknownProviderIds;

const MAX_PAGE_URL_LENGTH = 4 * 1024 * 1024;

function pageVisionRejection(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "payload";
  const kind = own(payload, "kind");
  const image = own(payload, "image_url");
  let url = own(payload, "dataUrl");
  // Only the legacy dataUrl format can omit kind and prompt.
  if (url === undefined || kind !== undefined || image !== undefined) {
    if (kind !== "page-vision") return "page-vision:kind";
    const provider = own(payload, "provider");
    if (provider !== undefined && provider !== "bridge" && provider !== "openai") return "page-vision:provider";
    if (typeof own(payload, "prompt") !== "string") return "page-vision:prompt";
    if (url !== undefined) return "page-vision:image-url";
    url = own(image, "url");
  }
  if (typeof url !== "string") return "page-vision:image-url";
  if (url.length > MAX_PAGE_URL_LENGTH) return "oversized";
  return /^data:image\/(?:jpeg|png|webp);base64,[a-z0-9+/]+={0,2}$/i.test(url) ? "" : "page-vision:image-url";
}

export function isOversizedPageVision(value: unknown): boolean {
  return own(value, "type") === "ML_PAGE_VISION" && pageVisionRejection(own(value, "payload")) === "oversized";
}

export function validateMessage(value: unknown): value is MLMessage {
  return describeMessageRejection(value) === "";
}

/** Empty for valid messages; never include prompt or image contents in diagnostics. */
export function describeMessageRejection(value: unknown): string {
  if (own(value, "version") !== "1") return "version";
  if (!safeId(own(value, "requestId"))) return "requestId";
  const type = own(value, "type");
  if (typeof type !== "string" || !type) return "type";
  if (["ML_GET_SETTINGS", "ML_GET_STATE", "ML_GET_METRICS", "ML_CANCEL_TRANSLATE_IMAGE"].includes(type)) return "";
  const payload = own(value, "payload");
  if (type === "ML_RECOGNIZE") {
    const url = own(payload, "dataUrl");
    return typeof url === "string" && url.length <= 12 * 1024 * 1024 &&
      /^data:image\/png;base64,iVBORw0KGgo[a-z0-9+/]+={0,2}$/i.test(url) ? "" : "invalid-ocr-image";
  }
  if (type === "ML_PAGE_VISION") return pageVisionRejection(payload);
  if (type === "ML_LOAD_IMAGE") return typeof own(payload, "url") === "string" && /^https?:/i.test(own(payload, "url") as string) ? "" : "payload";
  if (type === "ML_DETECT_IMAGE") return payload && typeof payload === "object" && validateDetectPayload(payload) ? "" : "payload";
  if (type === "ML_TRANSLATE_IMAGE") return validateProviderRequest(payload) ? "" : "payload";
  if (type === "ML_RETRY_IMAGE") return safeId(own(payload, "pageId")) && (own(payload, "phase") === undefined || ["idle", "detecting", "translating", "rendering", "ready", "failed", "stale"].includes(own(payload, "phase") as string)) ? "" : "payload";
  if (type === "ML_TOGGLE_IMAGE") return safeId(own(payload, "pageId")) && typeof own(payload, "show") === "boolean" ? "" : "payload";
  return `unsupported-type:${type}`.slice(0, 120).replace(/[\x00-\x1f\x7f]/g, "?");
}

function validateDetectPayload(payload: object): boolean {
  const width = own(payload, "width");
  const height = own(payload, "height");
  const data = own(payload, "data");
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || (width as number) < 1 || (height as number) < 1 || (width as number) > MAX_IMAGE_EDGE || (height as number) > MAX_IMAGE_EDGE || (width as number) * (height as number) > MAX_IMAGE_PIXELS) return false;
  const byteLength = data instanceof ArrayBuffer ? data.byteLength : ArrayBuffer.isView(data) ? data.byteLength : -1;
  if (byteLength !== (width as number) * (height as number) && byteLength !== (width as number) * (height as number) * 4) return false;
  const options = own(payload, "options");
  if (options === undefined) return true;
  if (!options || typeof options !== "object") return false;
  const scale = own(options, "scale");
  const maxDetectionPixels = own(options, "maxDetectionPixels");
  const timeoutMs = own(options, "timeoutMs");
  return (scale === undefined || (finite(scale) && (scale as number) > 0)) && (maxDetectionPixels === undefined || (Number.isSafeInteger(maxDetectionPixels) && (maxDetectionPixels as number) > 0)) && (timeoutMs === undefined || (finite(timeoutMs) && (timeoutMs as number) >= 0));
}

export function errorResponse<T>(requestId: string, code: ErrorCode, message: string, retryable = false): MLResponse<T> {
  return { ok: false, type: "ML_ERROR", version: "1", requestId, error: { code, message, retryable } };
}

export function resultResponse<T>(requestId: string, payload: T): MLResponse<T> {
  return { ok: true, type: "ML_RESULT", version: "1", requestId, payload };
}

export function validateConfig(config: ProviderConfig): boolean {
  const concurrency = config?.batchConcurrency ?? config?.concurrency;
  if (!config || typeof config.id !== "string" || config.id.length === 0 || !Number.isInteger(config.batchSize) || config.batchSize <= 0 || !Number.isInteger(concurrency) || (concurrency as number) <= 0 || !Number.isInteger(config.maxTextLength) || config.maxTextLength <= 0 || !Number.isFinite(config.timeoutMs) || config.timeoutMs <= 0 || (config.batchTimeoutMs !== undefined && (!Number.isFinite(config.batchTimeoutMs) || config.batchTimeoutMs <= 0)) || (config.translateBudgetMs !== undefined && (!Number.isInteger(config.translateBudgetMs) || config.translateBudgetMs < MIN_TRANSLATE_BUDGET_MS || config.translateBudgetMs > MAX_TRANSLATE_BUDGET_MS)) || typeof config.enabled !== "boolean") return false;
  if (config.kind === "bridge") return (typeof config.baseUrl === "string" && /^https?:\/\//i.test(config.baseUrl)) || (typeof config.command === "string" && config.command.length > 0);
  return typeof config.model === "string" && config.model.length > 0 && /^https?:\/\//i.test(config.baseUrl || config.endpoint || "");
}
