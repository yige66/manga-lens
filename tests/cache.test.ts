import { describe, expect, it } from "vitest";
import { MemoryTranslationCache } from "../src/background/cache.js";
import { TranslationService } from "../src/background/translation-service.js";
import { filterPlaceholderTranslations, normalizeProviderPayload } from "../src/providers/response.js";
import type { ProviderRequest, ProviderResult } from "../src/shared/contracts.js";
import { makeRequest } from "./helpers/provider.js";

function result(requestId: string): ProviderResult {
  return { version: "1", requestId, pageId: "page-1", provider: "bridge", targetLang: "zh-CN", cached: false, entries: [], skippedBlocks: [0], uncoveredBlocks: [], usage: { elapsedMs: 1 } };
}

function validResult(request: ProviderRequest): ProviderResult {
  return normalizeProviderPayload({ entries: [{ id: 0, src: "Hello", zh: "你好" }] }, request);
}

class SeededCache extends MemoryTranslationCache {
  deletes = 0;

  async delete(key: string): Promise<void> {
    this.deletes += 1;
    await super.delete(key);
  }
}

describe("translation cache and idempotency", () => {
  it("treats a cached placeholder as a miss, purges it, and requests fresh data", async () => {
    const cache = new SeededCache();
    let calls = 0;
    const service = new TranslationService({ cache, providers: { bridge: { translateImage: async (request) => { calls += 1; return validResult(request); } } } });
    const request = makeRequest("bridge");
    const stale = validResult(request);
    stale.entries[0].translatedText = "瀛楄抗鏃犳硶杈ㄨ";
    await cache.set("stale", stale);
    const originalGet = cache.get.bind(cache);
    cache.get = async (key) => key === "stale" ? originalGet(key) : originalGet("stale");

    const result = await service.translate(request);

    expect(result.cached).toBe(false);
    expect(result.entries[0].translatedText).toBe("你好");
    expect(calls).toBe(1);
    expect(cache.deletes).toBe(1);
  });

  it("keeps a normal cached result as a cache hit", async () => {
    const cache = new SeededCache();
    let calls = 0;
    const service = new TranslationService({ cache, providers: { bridge: { translateImage: async (request) => { calls += 1; return validResult(request); } } } });
    const request = makeRequest("bridge");
    await service.translate(request);
    const result = await service.translate({ ...request, requestId: "cached-request" });

    expect(result.cached).toBe(true);
    expect(result.usage?.cacheHit).toBe(true);
    expect(calls).toBe(1);
    expect(cache.deletes).toBe(0);
  });

  it("uses the shared placeholder filter for cached result cleanup", () => {
    const request = { ...makeRequest(), blocks: [0, 1].map((id) => ({ ...makeRequest().blocks[0], id })) };
    const parsed = normalizeProviderPayload({ entries: [{ id: 0, src: "a", zh: "瀛楄抗鏃犳硶杈ㄨ" }, { id: 1, src: "b", zh: "你好" }] }, request);
    const cached = validResult({ ...request, blocks: [request.blocks[0]] });
    cached.entries.push({ ...cached.entries[0], id: 1, blockId: 1, translatedText: "瀛楄抗鏃犳硶杈ㄨ" });
    const filtered = filterPlaceholderTranslations(cached);

    expect(parsed.entries.map((entry) => entry.blockId)).toEqual([1]);
    expect(filtered.result.entries.map((entry) => entry.blockId)).toEqual([0]);
    expect(filtered.placeholderBlocks).toEqual([1]);
    expect(filtered.result.uncoveredBlocks).toEqual([1]);
  });

  it("returns a cached result for the same page/source/generation and avoids a second provider call", async () => {
    const cache = new MemoryTranslationCache();
    let calls = 0;
    const service = new TranslationService({ cache, providers: { bridge: { translateImage: async (request) => { calls += 1; return validResult(request); } }, openai: { translateImage: async (request) => validResult(request) } } });
    const firstRequest = makeRequest("bridge");
    const first = await service.translate(firstRequest);
    const second = await service.translate({ ...firstRequest, requestId: "request-2" });
    expect(first.cached).toBe(false);
    expect(first.usage?.cacheHit).toBe(false);
    expect(second.cached).toBe(true);
    expect(second.usage?.cacheHit).toBe(true);
    expect(calls).toBe(1);
  });

  it("does not cache an empty provider result", async () => {
    const cache = new MemoryTranslationCache();
    let calls = 0;
    const service = new TranslationService({ cache, providers: { bridge: { translateImage: async (request) => { calls += 1; return result(request.requestId); } } } });
    const request = makeRequest("bridge");
    await service.translate(request);
    await service.translate({ ...request, requestId: "empty-retry" });
    expect(calls).toBe(2);
  });

  it("does not let a partially translated sheet or a stale unpaired entry suppress a fresh request", async () => {
    const cache = new SeededCache();
    const request = makeRequest();
    const sheet = { ...request, blocks: [request.blocks[0], { ...request.blocks[0], id: 8 }] };
    let calls = 0;
    const service = new TranslationService({ cache, providers: { bridge: { translateImage: async input => {
      calls++;
      return normalizeProviderPayload({ entries: [{ id: 0, src: "Hello", zh: "你好" },
        ...(calls > 1 ? [{ id: 8, src: "Squeak", zh: "吱" }] : [])] }, input);
    } } } });
    expect((await service.translate(sheet)).uncoveredBlocks).toEqual([8]);
    expect((await service.translate(sheet)).entries.map(item => item.blockId)).toEqual([0, 8]);
    expect((await service.translate(sheet)).cached).toBe(true);
    expect(calls).toBe(2);
    const stale = validResult(request);
    stale.entries[0].sourceText = "";
    cache.get = async () => stale;
    expect((await service.translate(request)).cached).toBe(false);
    expect(cache.deletes).toBe(1);
  });

  it("does not cache a response whose entries all have unknown block ids", async () => {
    const cache = new MemoryTranslationCache();
    let calls = 0;
    const service = new TranslationService({ cache, providers: { bridge: { translateImage: async (request) => {
      calls += 1;
      const response = validResult(request);
      response.entries[0].blockId = 99;
      return response;
    } } } });
    const request = makeRequest("bridge");
    expect((await service.translate(request)).entries).toEqual([]);
    expect((await service.translate({ ...request, requestId: "invalid-retry" })).entries).toEqual([]);
    expect(calls).toBe(2);
  });

  it("skips cache reads for backfill requests and caches a successful response", async () => {
    const cache = new MemoryTranslationCache();
    let calls = 0;
    const service = new TranslationService({ cache, providers: { bridge: { translateImage: async (request) => {
      calls += 1;
      const response = validResult(request);
      response.entries[0].translatedText = `译文-${calls}`;
      return response;
    } } } });
    const request = makeRequest("bridge");
    await service.translate(request);
    const backfill = await service.translate({ ...request, requestId: "backfill", skipCache: true });
    const cached = await service.translate({ ...request, requestId: "after-backfill" });
    expect(backfill.cached).toBe(false);
    expect(backfill.usage?.cacheHit).toBe(false);
    expect(cached.cached).toBe(true);
    expect(cached.usage?.cacheHit).toBe(true);
    expect(cached.entries[0].translatedText).toBe("译文-2");
    expect(calls).toBe(2);
  });

  it("does not cache a provider result that arrives after cancellation", async () => {
    const cache = new MemoryTranslationCache();
    let calls = 0;
    let resolveLate!: (value: ProviderResult) => void;
    const service = new TranslationService({
      cache,
      providers: {
        bridge: {
          translateImage: async (request) => {
            calls += 1;
            if (calls === 1) return new Promise<ProviderResult>((resolve) => { resolveLate = resolve; });
            return validResult(request);
          }
        },
        openai: { translateImage: async (request) => result(request.requestId) }
      }
    });
    const request = makeRequest("bridge");
    const controller = new AbortController();
    const pending = service.translate(request, controller.signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort();
    resolveLate(validResult(request));
    await expect(pending).rejects.toMatchObject({ code: "PROVIDER_TIMEOUT" });

    const retry = await service.translate({ ...request, requestId: "retry-after-cancel" });
    expect(retry.cached).toBe(false);
    expect(calls).toBe(2);
  });

  it("does not reuse a result for a different contact-sheet block scope", async () => {
    const cache = new MemoryTranslationCache();
    let calls = 0;
    const service = new TranslationService({ cache, providers: { bridge: { translateImage: async (request) => { calls += 1; return validResult(request); } }, openai: { translateImage: async (request) => validResult(request) } } });
    const request = makeRequest("bridge");
    await service.translate(request);
    await service.translate({ ...request, requestId: "scope-2", blocks: [{ ...request.blocks[0], rect: { x: 5, y: 5, w: 20, h: 18 }, strokeMask: { ...request.blocks[0].strokeMask, bounds: { x: 5, y: 5, w: 20, h: 18 } } }] });
    expect(calls).toBe(2);
  });

  it("invalidates the ready result when generation or source identity changes", async () => {
    const cache = new MemoryTranslationCache();
    let calls = 0;
    const service = new TranslationService({ cache, providers: { bridge: { translateImage: async (request) => { calls += 1; return validResult(request); } }, openai: { translateImage: async (request) => validResult(request) } } });
    const request = makeRequest("bridge");
    await service.translate(request);
    await service.translate({ ...request, requestId: "generation-1", generation: 1 });
    await service.translate({ ...request, requestId: "source-2", sourceIdentity: `${request.sourceIdentity}-changed` });
    expect(calls).toBe(3);
  });

  it("drops an unknown provider entry while preserving valid entries", async () => {
    const cache = new MemoryTranslationCache();
    const service = new TranslationService({
      cache,
      providers: {
        bridge: {
          translateImage: async (request) => {
            const valid = normalizeProviderPayload({ entries: [{ id: 0, src: "Hello", zh: "你好" }] }, request);
            return {
              ...valid,
              entries: [{ ...valid.entries[0], id: 99, blockId: 99 }, ...valid.entries]
            };
          }
        },
        openai: { translateImage: async (request) => normalizeProviderPayload({ entries: [] }, request) }
      }
    });

    const result = await service.translate(makeRequest("bridge"));

    expect(result.entries.map((entry) => entry.blockId)).toEqual([0]);
    expect(result.warning).toContain("invalid-provider-id:99");
  });
});
