import type { EntryStyle, ProviderRequest, ProviderResult, TextBlock, TranslationEntry } from "../shared/contracts.js";
import { ProviderError } from "../shared/providers.js";
import { filterUnknownProviderIds, MAX_TEXT_UNITS, validateProviderResult } from "../shared/validation.js";

interface RawEntry {
  id?: unknown;
  blockId?: unknown;
  src?: unknown;
  sourceText?: unknown;
  zh?: unknown;
  translatedText?: unknown;
  lines?: unknown;
  confidence?: unknown;
  style?: Record<string, unknown>;
  warning?: unknown;
}

const PLACEHOLDER_TRANSLATION_PATTERN = /(?:字迹无法辨认|无法辨认|无法识别|无法拼清|字迹不清|笔画不清|文字不清|瀛楄抗鏃犳硶杈ㄨ|鏃犳硶杈ㄨ|鏃犳硶璇嗗埆|瓧杩规棤娉曡鲸璁|鏃犳硶鎷兼竻|鎷间笉娓厊闅句互杈ㄨ|闅句互杈ㄨ|瀛楄抗涓嶆竻|绗旂敾涓嶆竻|鏂囧瓧涓嶆竻|无可辨认|不可辨认|无法辨识|不含文字|无文字|没有文字|装饰性图案|装饰图案|仅为装饰|illegible|unreadable|cannot\s+read|no legible text|no text here|decorative pattern|not text)/iu;

// Some providers return punctuation-only mojibake for a block that still needs a
// focused retry. The CJK characters below are the common UTF-8-decoding remnants
// of full-width punctuation (for example, "鈥︹€?").
const PUNCTUATION_ONLY_PATTERN = /^(?:[\s\p{P}\p{S}]|鈥|銆|併)+$/u;

export function isPlaceholderTranslation(value: string): boolean {
  return PLACEHOLDER_TRANSLATION_PATTERN.test(value.normalize("NFKC"));
}

export function isPunctuationOnlyTranslation(value: string): boolean {
  const normalized = value.normalize("NFKC").trim();
  return normalized.length > 0 && PUNCTUATION_ONLY_PATTERN.test(normalized);
}

/** Leave copied English dialogue and stray letters retryable. Preserve single words, numbers and short Chinese replies. */
export function needsTranslation(source: string, translation: string, target: string): boolean {
  if (!translation.trim() || isPunctuationOnlyTranslation(translation)) return true;
  if (!/^zh\b/i.test(target) || !/[a-z][\s,]+[a-z]/i.test(source)) return false;
  const words = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "");
  const output = words(translation);
  return /^[a-z]+$/.test(output) && (output.length === 1 || output === words(source));
}

export function filterEmptyTranslations(result: ProviderResult): { result: ProviderResult; emptyBlocks: number[] } {
  const invalid = result.entries.filter(entry => entry.status !== "translated" ||
    needsTranslation(entry.sourceText, entry.translatedText, result.targetLang));
  const emptyBlocks = [...new Set(invalid.map(entry => entry.blockId))].sort((left, right) => left - right);
  if (!emptyBlocks.length) return { result, emptyBlocks };
  const skipped = new Set(result.skippedBlocks);
  return {
    result: {
      ...result,
      entries: result.entries.filter(entry => !invalid.includes(entry)),
      uncoveredBlocks: [...new Set([...result.uncoveredBlocks, ...emptyBlocks])].filter((blockId) => !skipped.has(blockId)).sort((left, right) => left - right)
    },
    emptyBlocks
  };
}

export function filterPlaceholderTranslations(result: ProviderResult): { result: ProviderResult; placeholderBlocks: number[] } {
  const placeholderBlocks = [...new Set(result.entries.filter((entry) => isPlaceholderTranslation(entry.translatedText)).map((entry) => entry.blockId))].sort((left, right) => left - right);
  if (!placeholderBlocks.length) return { result, placeholderBlocks };
  const skippedBlocks = [...new Set([...result.skippedBlocks, ...placeholderBlocks])].sort((left, right) => left - right);
  const noTextWarning = `no-text:${placeholderBlocks.join(",")}`;
  const warnings = result.warning?.split("; ").filter(Boolean) ?? [];
  if (!warnings.includes(noTextWarning)) warnings.push(noTextWarning);
  return {
    result: {
      ...result,
      entries: result.entries.filter((entry) => !isPlaceholderTranslation(entry.translatedText)),
      skippedBlocks,
      uncoveredBlocks: result.uncoveredBlocks.filter((blockId) => !placeholderBlocks.includes(blockId)),
      warning: warnings.join("; ").slice(0, 512) || undefined
    },
    placeholderBlocks
  };
}

export function parseJsonPayload(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const stripped = value.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start < 0 || end < start) throw new ProviderError("SCHEMA_INVALID", "Provider response is not JSON", false);
  const fragment = stripped.slice(start, end + 1);
  try {
    return JSON.parse(fragment);
  } catch {
    try {
      return JSON.parse(fragment.replace(/,\s*([}\]])/g, "$1"));
    } catch {
      throw new ProviderError("SCHEMA_INVALID", "Provider response contains invalid JSON", false);
    }
  }
}

export function normalizeProviderPayload(payload: unknown, request: ProviderRequest): ProviderResult {
  const parsed = parseJsonPayload(payload);
  const root = Array.isArray(parsed) ? { entries: parsed } : parsed as Record<string, unknown>;
  if (!root || typeof root !== "object" || !Array.isArray((root as { entries?: unknown }).entries ?? (root as { translations?: unknown }).translations ?? (root as { blocks?: unknown }).blocks)) {
    throw new ProviderError("SCHEMA_INVALID", "Provider response must contain an entries array", false);
  }
  const rawEntries = ((root as { entries?: unknown[] }).entries ?? (root as { translations?: unknown[] }).translations ?? (root as { blocks?: unknown[] }).blocks)!;
  const entries: TranslationEntry[] = [];
  const seenBlocks = new Set<number>();
  const warnings: string[] = [];
  const skipped = new Set<number>();
  const transcribed = new Map<number, string>();
  for (let index = 0; index < rawEntries.length; index++) {
    const raw = rawEntries[index];
    if (!raw || typeof raw !== "object") throw new ProviderError("SCHEMA_INVALID", "Provider entry is not an object", false);
    const item = raw as RawEntry;
    const rawId = item.blockId ?? item.id;
    const blockId = typeof rawId === "string" ? Number(rawId) : Number.isInteger(rawId) ? rawId : Number(rawId);
    const block = resolveBlock(blockId, request);
    if (!block) {
      warnings.push(`invalid-provider-id:${String(rawId)}`);
      continue;
    }
    if (seenBlocks.has(block.id)) throw new ProviderError("SCHEMA_INVALID", `Provider returned duplicate block ${block.id}`, false);
    const sourceText = typeof item.src === "string" ? item.src.trim() : typeof item.sourceText === "string" ? item.sourceText.trim() : "";
    const translatedText = typeof item.zh === "string" ? item.zh.trim() : typeof item.translatedText === "string" ? item.translatedText.trim() : "";
    if (!translatedText || isPunctuationOnlyTranslation(translatedText)) {
      if (sourceText && sourceText.length <= MAX_TEXT_UNITS) transcribed.set(block.id, sourceText);
      continue;
    }
    const entry: TranslationEntry = {
      id: index,
      blockId: block.id,
      sourceText,
      translatedText,
      lines: Array.isArray(item.lines) && item.lines.every((line) => typeof line === "string") ? item.lines as string[] : undefined,
      textRect: { ...block.rect },
      style: styleFor(block, item.style),
      confidence: typeof item.confidence === "number" && Number.isFinite(item.confidence) ? Math.max(0, Math.min(1, item.confidence)) : block.confidence,
      overflow: false,
      status: "translated",
      warning: typeof item.warning === "string" ? item.warning.slice(0, 512) : undefined
    };
    entries.push(entry);
    seenBlocks.add(block.id);
  }
  const requestedSkipped = Array.isArray((root as { skippedBlocks?: unknown }).skippedBlocks) ? (root as { skippedBlocks: unknown[] }).skippedBlocks : [];
  for (const value of requestedSkipped) {
    const block = resolveBlock(value, request);
    if (!block) {
      warnings.push(`invalid-provider-id:${String(value)}`);
      continue;
    }
    skipped.add(block.id);
  }

  const uncovered = new Set<number>();
  const requestedUncovered = Array.isArray((root as { uncoveredBlocks?: unknown }).uncoveredBlocks) ? (root as { uncoveredBlocks: unknown[] }).uncoveredBlocks : [];
  for (const value of requestedUncovered) {
    const block = resolveBlock(value, request);
    if (!block) throw new ProviderError("SCHEMA_INVALID", "Provider uncoveredBlocks contains an unknown block", false);
    uncovered.add(block.id);
  }
  for (const block of request.blocks) if (!seenBlocks.has(block.id) && !skipped.has(block.id)) uncovered.add(block.id);

  const result: ProviderResult = {
    version: "1",
    requestId: request.requestId,
    pageId: request.pageId,
    provider: request.provider,
    targetLang: request.targetLang,
    cached: false,
    entries,
    skippedBlocks: [...skipped].sort((a, b) => a - b),
    ...(transcribed.size ? { skippedSources: Object.fromEntries([...transcribed].filter(([id]) => skipped.has(id))) } : {}),
    uncoveredBlocks: [...uncovered].filter((id) => !skipped.has(id)).sort((a, b) => a - b),
    warning: combineWarnings(typeof (root as { warning?: unknown }).warning === "string" ? String((root as { warning: string }).warning).slice(0, 512) : undefined, warnings),
    usage: { elapsedMs: 0, rawResponse: redactRawResponse(parsed) }
  };
  const filtered = filterUnknownProviderIds(filterEmptyTranslations(filterPlaceholderTranslations(result).result).result, request).result;
  if (request.blocks.length === 1 && filtered.entries.length === 0) {
    if (rawEntries.length === 1) {
      const rebound = parseRawEntry(rawEntries[0], request.blocks[0], 0);
      if (rebound && !needsTranslation(rebound.sourceText, rebound.translatedText, request.targetLang)) {
        filtered.entries = [rebound];
        filtered.uncoveredBlocks = [];
        filtered.warning = [filtered.warning, "rebound-single-block"].filter(Boolean).join("; ") || undefined;
        filtered.usage = { ...filtered.usage, elapsedMs: filtered.usage?.elapsedMs ?? 0, rebound: true };
      }
    } else if (rawEntries.length > 1) {
      filtered.warning = [filtered.warning, "ambiguous-rebind"].filter(Boolean).join("; ") || undefined;
      filtered.usage = { ...filtered.usage, elapsedMs: filtered.usage?.elapsedMs ?? 0, rebindWarning: "ambiguous-rebind" };
    }
  }
  if (!validateProviderResult(filtered, request)) throw new ProviderError("SCHEMA_INVALID", "Provider response failed the Manga Lens contract", false);
  return filtered;
}

function redactRawResponse(value: unknown): string {
  try {
    const json = JSON.stringify(value, (_key, item) => /key|token|authorization|cookie|secret|password/i.test(_key) ? "[REDACTED]" : item);
    return json.slice(0, 2048);
  } catch {
    return "[unserializable-provider-response]";
  }
}

function parseRawEntry(raw: unknown, block: TextBlock, index: number): TranslationEntry | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const item = raw as RawEntry;
  const sourceText = typeof item.src === "string" ? item.src.trim() : typeof item.sourceText === "string" ? item.sourceText.trim() : "";
  const translatedText = typeof item.zh === "string" ? item.zh.trim() : typeof item.translatedText === "string" ? item.translatedText.trim() : "";
  if (!translatedText || isPunctuationOnlyTranslation(translatedText) || isPlaceholderTranslation(translatedText)) return undefined;
  return {
    id: index,
    blockId: block.id,
    sourceText,
    translatedText,
    lines: Array.isArray(item.lines) && item.lines.every((line) => typeof line === "string") ? item.lines as string[] : undefined,
    textRect: { ...block.rect },
    style: styleFor(block, item.style),
    confidence: typeof item.confidence === "number" && Number.isFinite(item.confidence) ? Math.max(0, Math.min(1, item.confidence)) : block.confidence,
    overflow: false,
    status: "translated",
    warning: typeof item.warning === "string" ? item.warning.slice(0, 512) : undefined
  };
}

function combineWarnings(base: string | undefined, warnings: string[]): string | undefined {
  const values = [base, ...warnings].filter(Boolean);
  return values.length ? values.join("; ").slice(0, 512) : undefined;
}

function resolveBlock(id: unknown, request: ProviderRequest): TextBlock | undefined {
  const numericId = typeof id === "string" ? Number(id) : typeof id === "number" ? id : undefined;
  if (numericId === undefined || !Number.isInteger(numericId)) return undefined;
  return request.blocks.find((candidate) => candidate.id === numericId) ?? (request.blocks.length === 1 ? undefined : request.blocks[numericId]);
}

export function styleFor(block: TextBlock, raw?: Record<string, unknown>): EntryStyle {
  const tallEnoughForVertical = block.rect.h > block.rect.w * 2;
  const wideEnoughForHorizontal = block.rect.w >= block.rect.h * 1.2;
  const requested = raw?.orientation === "v" || raw?.orientation === "h" ? raw.orientation : block.orientation === "v" ? "v" : "h";
  const orientation: EntryStyle["orientation"] = requested === "v" && tallEnoughForVertical ? "v" : requested === "h" && wideEnoughForHorizontal ? "h" : tallEnoughForVertical ? "v" : "h";
  const weight = raw?.weight === 300 || raw?.weight === 400 || raw?.weight === 500 || raw?.weight === 600 || raw?.weight === 700 || raw?.weight === 800 ? raw.weight : 400;
  return {
    orientation,
    color: typeof raw?.color === "string" ? raw.color : block.foreground,
    fill: raw?.fill === "transparent" || typeof raw?.fill === "string" ? raw.fill : block.background,
    outline: typeof raw?.outline === "number" && Number.isFinite(raw.outline) ? Math.max(0, raw.outline) : 0,
    outlineColor: typeof raw?.outlineColor === "string" ? raw.outlineColor : undefined,
    shadow: typeof raw?.shadow === "number" && Number.isFinite(raw.shadow) ? Math.max(0, raw.shadow) : undefined,
    shadowColor: typeof raw?.shadowColor === "string" ? raw.shadowColor : undefined,
    weight,
    fontFamily: raw?.fontFamily === "serif" || raw?.fontFamily === "rounded" || raw?.fontFamily === "handwritten" || raw?.fontFamily === "condensed" || raw?.fontFamily === "system" ? raw.fontFamily : "sans",
    fontSize: typeof raw?.fontSize === "number" && Number.isFinite(raw.fontSize) ? Math.max(8, Math.min(26, raw.fontSize)) : 18,
    lineHeight: typeof raw?.lineHeight === "number" && Number.isFinite(raw.lineHeight) ? Math.max(1, Math.min(2, raw.lineHeight)) : 1.16,
    align: raw?.align === "center" || raw?.align === "right" ? raw.align : "left",
    lineCount: block.lineCount,
    slant: typeof raw?.slant === "number" && Number.isFinite(raw.slant) ? Math.max(-20, Math.min(20, raw.slant)) : undefined,
    inferred: raw?.inferred !== false
  };
}
