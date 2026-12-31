import type { ProviderKind, ProviderRequest, ProviderResult } from "../shared/contracts.js";
import { providerCacheKey, ProviderError, type ImageProvider } from "../shared/providers.js";
import { filterEmptyTranslations, filterPlaceholderTranslations } from "../providers/response.js";
import { filterUnknownProviderIds, validateProviderRequest, validateProviderResult } from "../shared/validation.js";
import type { TranslationCache } from "./cache.js";

export interface TranslationServiceOptions {
  cache: TranslationCache;
  providers: Partial<Record<ProviderKind, Pick<ImageProvider, "translateImage">>>;
}

export class TranslationService {
  private readonly cache: TranslationCache;
  private readonly providers: TranslationServiceOptions["providers"];

  constructor(options: TranslationServiceOptions) {
    this.cache = options.cache;
    this.providers = options.providers;
  }

  async translate(request: ProviderRequest, signal?: AbortSignal): Promise<ProviderResult> {
    if (!validateProviderRequest(request)) throw new ProviderError("SCHEMA_INVALID", "Invalid provider request", false);
    const startedAt = performance.now();
    throwIfAborted(signal);
    const key = providerCacheKey({
      pageId: request.pageId,
      sourceIdentity: request.sourceIdentity ?? request.pageId,
      generation: request.generation ?? 0,
      width: request.image.width,
      height: request.image.height,
      detectorVersion: request.detectorVersion ?? "s1-prep-v1",
      provider: request.provider,
      sourceLang: request.sourceLang,
      targetLang: request.targetLang,
      glossaryIdentity: JSON.stringify(request.glossary ?? []),
      styleVersion: request.styleVersion ?? "s2-default",
      blockScope: JSON.stringify({ policy: "s8-explicit-uncovered-v1", blocks: request.blocks.map((block) => ({ id: block.id, rect: block.rect, orientation: block.orientation })) })
    });
    let cached = request.skipCache ? undefined : await this.cache.get(key);
    throwIfAborted(signal);
    if (cached) {
      if (!Array.isArray(cached.uncoveredBlocks)) cached.uncoveredBlocks = [];
      if (!Array.isArray(cached.skippedBlocks)) cached.skippedBlocks = [];
      if (!Array.isArray(cached.entries)) cached.entries = [];
      const filteredCached = filterPlaceholderTranslations(filterEmptyTranslations(cached).result);
      if (filteredCached.placeholderBlocks.length) {
        await this.cache.delete(key);
        cached = undefined;
      } else {
        cached = filteredCached.result;
      }
    }
    if (cached && validateProviderResult({ ...cached, requestId: request.requestId, pageId: request.pageId, provider: request.provider, targetLang: request.targetLang }, request)) {
      return {
        ...cached,
        requestId: request.requestId,
        pageId: request.pageId,
        provider: request.provider,
        targetLang: request.targetLang,
        cached: true,
        usage: { ...cached.usage, elapsedMs: performance.now() - startedAt, cacheHit: true }
      };
    }
    const provider = this.providers[request.provider];
    if (!provider) throw new ProviderError("PROVIDER_REJECTED", `Provider ${request.provider} is unavailable`, false);
    const result = await provider.translateImage(request, signal);
    throwIfAborted(signal);
    const filtered = filterUnknownProviderIds(filterEmptyTranslations(filterPlaceholderTranslations(result).result).result, request).result;
    if (!validateProviderResult(filtered, request)) throw new ProviderError("SCHEMA_INVALID", describeResultFailure(filtered, request), false);
    throwIfAborted(signal);
    if (filtered.entries.length > 0) await this.cache.set(key, { ...filtered, cached: false });
    return { ...filtered, cached: false, usage: { ...filtered.usage, elapsedMs: performance.now() - startedAt, cacheHit: false } };
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ProviderError("PROVIDER_TIMEOUT", "Provider request aborted", true);
}

function describeResultFailure(result: unknown, request: ProviderRequest): string {
  if (!result || typeof result !== "object") return "result-not-object";
  const value = result as Record<string, unknown>;
  const known = new Set(request.blocks.map((block) => block.id));
  const entries = Array.isArray(value.entries) ? value.entries as Array<Record<string, unknown>> : [];
  const ids = new Set<number>();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") return "entry-not-object";
    if (!Number.isInteger(entry.id) || ids.has(entry.id as number)) return `entry-id-bad:${String(entry.id)}`;
    ids.add(entry.id as number);
    if (!Number.isInteger(entry.blockId) || !known.has(entry.blockId as number)) return `entry-block-unknown:${String(entry.blockId)}`;
    if (typeof entry.translatedText !== "string" || !entry.translatedText.trim()) return `entry-empty:${String(entry.blockId)}`;
  }
  const skipped = Array.isArray(value.skippedBlocks) ? value.skippedBlocks as unknown[] : [];
  for (const id of skipped) if (!Number.isInteger(id) || !known.has(id as number)) return `skipped-unknown:${String(id)}`;
  if (!Array.isArray(value.uncoveredBlocks)) return "uncovered-missing";
  for (const id of value.uncoveredBlocks as unknown[]) if (!Number.isInteger(id) || !known.has(id as number)) return `uncovered-unknown:${String(id)}`;
  return `shape:${Object.keys(value).join(",")}`;
}
