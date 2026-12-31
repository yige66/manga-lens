import type { EntryStyle, ProviderRequest, ProviderResult, TextBlock, TranslationEntry } from "../shared/contracts.js";
import { ProviderError } from "../shared/providers.js";
import { MAX_TEXT_UNITS, validateProviderResult } from "../shared/validation.js";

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

function comparable(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "");
}

/** Repeated lines can legitimately occur in different bubbles. Only a unique
 * transcript in another identified region is evidence against a returned ID. */
function sourceConflict(blocks: TextBlock[]) {
  const owners = new Map<string, number | null>();
  const key = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[\p{P}\s]+/gu, " ").trim();
  for (const block of blocks) {
    const text = key(block.sourceText);
    if (text) owners.set(text, owners.has(text) ? null : block.id);
  }
  return (block: TextBlock, source: string) => {
    if (!key(block.sourceText)) return false;
    const owner = owners.get(key(source));
    return owner != null && owner !== block.id;
  };
}

/** A transcript is required for safe erasure. Check only observable mismatches;
 * the glossary can deliberately retain a name or abbreviation in the original script. */
export function needsTranslation(source: string, translation: string, target: string, glossary?: ProviderRequest["glossary"]): boolean {
  if (![source, translation].every(text => typeof text === "string" && text.length <= MAX_TEXT_UNITS &&
    /[\p{L}\p{N}]/u.test(text) && !isPunctuationOnlyTranslation(text))) return true;
  if (isPlaceholderTranslation(translation) ||
      /^[\s\p{P}]*(?:unreadable|illegible|cannot read|no text|无法识别|无法辨认|无文字)[\s\p{P}]*$/iu.test(source)) return true;
  const original = comparable(source);
  const output = comparable(translation);
  const chinese = /^zh\b/i.test(target);
  // An isolated hyphen copied between Chinese characters from a line-broken
  // Latin word needs contextual review. Keep expressive runs such as “——”.
  if (chinese && /[A-Za-z]{2,}[-‐]\s*[A-Za-z]{2,}/u.test(source) &&
      /\p{Script=Han}[-‐—]\p{Script=Han}/u.test(translation)) return true;
  if (glossary?.length) {
    // Match whole words only ("Akira" is not a match in "Sakira"). Apply
    // longer aliases first so a full name can have its own approved rendering.
    const tokens = (text: string) => ` ${text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
    let remaining = tokens(source);
    let explicit = false;
    for (const { from, to } of [...glossary].sort((a, b) => b.from.length - a.from.length)) {
      // The built-in glossary contains Chinese renderings, even for readers
      // using a different target language. Do not require those Han spellings.
      if (!chinese && /\p{Script=Han}/u.test(to) && !/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(to)) continue;
      // East Asian names can touch particles or honorifics. Latin aliases
      // retain word boundaries so "Akira" still cannot match "Sakira".
      const token = tokens(from);
      const term = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}ー]{2,}$/u.test(token.trim())
        ? token.trim() : token;
      if (!term.trim() || !remaining.includes(term)) continue;
      if (!output.includes(comparable(to))) return true;
      remaining = remaining.replaceAll(term, " ");
      explicit = true;
    }
    if (explicit && !remaining.trim()) return false;
  }
  if (!/\p{L}/u.test(original)) return false;
  if (chinese && /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(original) && original === output) return true;
  if (chinese && /[\p{Script=Latin}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(original)) {
    return !/\p{Script=Han}/u.test(output);
  }
  if (original !== output) return false;
  if (/^ja\b/i.test(target)) return !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(output);
  if (/^ko\b/i.test(target)) return !/\p{Script=Hangul}/u.test(output);
  return /^en\b/i.test(target) && !/\p{Script=Latin}/u.test(output);
}

/** A transcribed but untranslated region must remain visible to the repair loop,
 * even if a provider also placed it in its non-text list. */
function markUncovered(result: ProviderResult, invalid: TranslationEntry[]): ProviderResult {
  if (!invalid.length) return result;
  const ids = new Set(invalid.map(item => item.blockId));
  const skippedSources = { ...result.skippedSources };
  for (const entry of invalid) {
    if (entry.sourceText?.trim() && entry.sourceText.length <= MAX_TEXT_UNITS) skippedSources[entry.blockId] = entry.sourceText;
  }
  return {
    ...result, entries: result.entries.filter(item => !ids.has(item.blockId)),
    skippedSources, skippedBlocks: result.skippedBlocks.filter(id => !ids.has(id)),
    uncoveredBlocks: [...new Set([...result.uncoveredBlocks, ...ids])].sort((a, b) => a - b)
  };
}

export function filterEmptyTranslations(result: ProviderResult, glossary?: ProviderRequest["glossary"]): { result: ProviderResult; emptyBlocks: number[] } {
  const invalid = result.entries.filter(entry => entry.status !== "translated" ||
    needsTranslation(entry.sourceText, entry.translatedText, result.targetLang, glossary));
  const emptyBlocks = [...new Set(invalid.map(entry => entry.blockId))].sort((left, right) => left - right);
  return { result: markUncovered(result, invalid), emptyBlocks };
}

export function filterPlaceholderTranslations(result: ProviderResult): { result: ProviderResult; placeholderBlocks: number[] } {
  const invalid = result.entries.filter(entry => isPlaceholderTranslation(entry.translatedText));
  const placeholderBlocks = [...new Set(invalid.map(entry => entry.blockId))].sort((a, b) => a - b);
  return { result: markUncovered(result, invalid), placeholderBlocks };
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
  const returned = new Set<number>();
  const warnings: string[] = [];
  const skipped = new Set<number>();
  const transcribed = new Map<number, string>();
  const conflicts = sourceConflict(request.blocks);
  if ("skippedSources" in root && root.skippedSources && typeof root.skippedSources === "object") {
    for (const [id, source] of Object.entries(root.skippedSources)) {
      const block = resolveBlock(id, request);
      if (block && typeof source === "string" && source.trim() && source.length <= MAX_TEXT_UNITS)
        transcribed.set(block.id, conflicts(block, source) ? block.sourceText.trim() : source.trim());
    }
  }
  let rebound = false;
  for (let index = 0; index < rawEntries.length; index++) {
    const raw = rawEntries[index];
    if (!raw || typeof raw !== "object") throw new ProviderError("SCHEMA_INVALID", "Provider entry is not an object", false);
    const item = raw as RawEntry;
    const rawId = item.blockId ?? item.id;
    const blockId = numericLabel(rawId);
    let block = resolveBlock(blockId, request);
    if (!block) {
      warnings.push(`invalid-provider-id:${String(rawId)}`);
      // A single crop has exactly one possible destination. Never infer a batch
      // label from array position; #1 might not be the second cell on the sheet.
      if (blockId === undefined || request.blocks.length !== 1 || rawEntries.length !== 1) continue;
      block = request.blocks[0];
      rebound = true;
    }
    if (returned.has(block.id)) throw new ProviderError("SCHEMA_INVALID", `Provider returned duplicate block ${block.id}`, false);
    returned.add(block.id);
    const sourceText = (typeof item.src === "string" ? item.src.trim() : typeof item.sourceText === "string" ? item.sourceText.trim() : "") || block.sourceText.trim();
    const translatedText = typeof item.zh === "string" ? item.zh.trim() : typeof item.translatedText === "string" ? item.translatedText.trim() : "";
    if (conflicts(block, sourceText)) {
      transcribed.set(block.id, block.sourceText.trim());
      warnings.push(`source-id-mismatch:${block.id}`);
      continue;
    }
    if (needsTranslation(sourceText, translatedText, request.targetLang, request.glossary)) {
      if (/[\p{L}\p{N}]/u.test(sourceText) && sourceText.length <= MAX_TEXT_UNITS) transcribed.set(block.id, sourceText);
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
    transcribed.delete(block.id);
    seenBlocks.add(block.id);
  }
  const requestedSkipped = Array.isArray((root as { skippedBlocks?: unknown }).skippedBlocks) ? (root as { skippedBlocks: unknown[] }).skippedBlocks : [];
  for (const value of requestedSkipped) {
    const block = resolveBlock(value, request);
    if (!block) {
      warnings.push(`invalid-provider-id:${String(value)}`);
      continue;
    }
    if (seenBlocks.has(block.id)) throw new ProviderError("SCHEMA_INVALID", `Provider block ${block.id} is both translated and skipped`, false);
    if (!transcribed.has(block.id) && !block.sourceText.trim()) skipped.add(block.id);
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
    ...(transcribed.size ? { skippedSources: Object.fromEntries(transcribed) } : {}),
    uncoveredBlocks: [...uncovered].filter((id) => !skipped.has(id)).sort((a, b) => a - b),
    warning: combineWarnings(typeof (root as { warning?: unknown }).warning === "string" ? String((root as { warning: string }).warning).slice(0, 512) : undefined, warnings),
    usage: { elapsedMs: 0, rawResponse: redactRawResponse(parsed) }
  };
  if (rebound && entries.length === 1) {
    result.warning = combineWarnings(result.warning, ["rebound-single-block"]);
    result.usage = { ...result.usage, elapsedMs: 0, rebound: true };
  } else if (request.blocks.length === 1 && !entries.length && rawEntries.length > 1) {
    result.warning = combineWarnings(result.warning, ["ambiguous-rebind"]);
    result.usage = { ...result.usage, elapsedMs: 0, rebindWarning: "ambiguous-rebind" };
  }
  if (!validateProviderResult(result, request)) throw new ProviderError("SCHEMA_INVALID", "Provider response failed the Manga Lens contract", false);
  return result;
}

function redactRawResponse(value: unknown): string {
  try {
    const json = JSON.stringify(value, (_key, item) => /key|token|authorization|cookie|secret|password/i.test(_key) ? "[REDACTED]" : item);
    return json.slice(0, 2048);
  } catch {
    return "[unserializable-provider-response]";
  }
}

function combineWarnings(base: string | undefined, warnings: string[]): string | undefined {
  const values = [base, ...warnings].filter(Boolean);
  return values.length ? values.join("; ").slice(0, 512) : undefined;
}

function numericLabel(id: unknown): number | undefined {
  const value = typeof id === "string" && /^\d+$/.test(id) ? Number(id) : id;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function resolveBlock(id: unknown, request: ProviderRequest): TextBlock | undefined {
  const label = numericLabel(id);
  return request.blocks.find(candidate => candidate.id === label);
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
