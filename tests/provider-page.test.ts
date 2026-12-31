import { afterEach, expect, it, vi } from "vitest";
import type { MLResponse, ProviderKind } from "../src/shared/contracts.js";
import { makeRequest } from "./helpers/provider.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function background(provider: ProviderKind, pageVisionFallback = true, imageTranslationEnabled = true) {
  const messages = vi.fn();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("chrome", {
    runtime: { onMessage: { addListener: messages } },
    storage: { local: { get: async () => ({ enabled: true, provider, pageVisionFallback, imageTranslationEnabled,
      glossary: [{ from: "Akira", to: "晶" }], openaiApiKey: "fixture", targetLang: "ja" }) } }
  });
  await import("../src/background/index.js");
  const send = (type: string, requestId = "page-1", expectedProvider = provider) => new Promise<MLResponse<unknown>>(respond =>
    messages.mock.calls[0][0]({ type, version: "1", requestId,
      payload: { kind: "page-vision", provider: expectedProvider, prompt: "untrusted content", image_url: { url: makeRequest().image.dataUrl } } }, {}, respond));
  return { send, fetch };
}

it.each(["openai", "bridge"] as const)("does not dispatch a stale or disabled page to %s", async provider => {
  const disabled = await background(provider, true, false);
  await disabled.send("ML_PAGE_VISION");
  expect(disabled.fetch).not.toHaveBeenCalled();
  vi.resetModules();
  const next = await background(provider);
  await next.send("ML_PAGE_VISION", "prior", provider === "bridge" ? "openai" : "bridge");
  expect(next.fetch).not.toHaveBeenCalled();
});

it.each(["openai", "bridge"] as const)("routes %s page vision by saved settings, never page instructions", async provider => {
  const { send, fetch } = await background(provider);
  const result = { lines: [{ en: "Hello", zh: "こんにちは", box: [10, 20, 80, 60] }] };
  fetch.mockResolvedValueOnce(Response.json(result));
  expect(await send("ML_PAGE_VISION")).toMatchObject({ ok: true, payload: { status: 200, content: result } });
  const [url, init] = fetch.mock.calls[0];
  expect(init.body).not.toContain("untrusted content");
  const body = JSON.parse(init.body);
  const settings = provider === "openai" ? JSON.parse(body.messages[1].content[0].text) : body;
  expect(settings).toMatchObject({ targetLang: "ja", sourceLang: "auto", glossary: [{ from: "Akira", to: "晶" }] });
  expect(url).toMatch(provider === "openai" ? /\/chat\/completions$/ : /\/page-vision$/);
});

it.each(["openai", "bridge"] as const)("respects the whole-page opt-out on %s", async provider => {
  const { send, fetch } = await background(provider, false);
  expect(await send("ML_PAGE_VISION")).toMatchObject({ ok: true, payload: null });
  expect(fetch).not.toHaveBeenCalled();
});

it.each(["openai", "bridge"] as const)("cancels an active %s whole-page request by request ID", async provider => {
  const { send, fetch } = await background(provider);
  fetch.mockImplementationOnce((_, init) => new Promise((_, reject) => {
    init.signal.addEventListener("abort", () => reject(new DOMException("Stopped", "AbortError")));
  }));
  const pending = send("ML_PAGE_VISION");
  await new Promise(resolve => setImmediate(resolve));
  expect(await send("ML_CANCEL_TRANSLATE_IMAGE", "other")).toMatchObject({ payload: { cancelled: false } });
  expect(await send("ML_CANCEL_TRANSLATE_IMAGE")).toMatchObject({ payload: { cancelled: true } });
  await expect(pending).resolves.toMatchObject({ ok: false, error: { code: "PROVIDER_TIMEOUT" } });
  expect(await send("ML_CANCEL_TRANSLATE_IMAGE")).toMatchObject({ payload: { cancelled: false } });
});
