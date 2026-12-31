import { BridgeProvider } from "../providers/bridge.js";
import { OpenAIProvider } from "../providers/openai.js";
import { BRIDGE_PAGE_VISION_TIMEOUT_MS, PAGE_VISION_PROMPT, PAGE_VISION_TIMEOUT_MS } from "../providers/page-vision.js";
import { recognizeLocal } from "./ocr.js";
import { DEFAULT_SETTINGS, normalizeOpenAIModel, type BridgeProviderConfig, type DetectImagePayload, type ErrorCode, type MLMessage, type MLResponse, type OpenAIProviderConfig, type ProviderConfig, type ProviderRequest, type ScannerSettings } from "../shared/contracts.js";
import { ProviderError } from "../shared/providers.js";
import { describeMessageRejection, errorResponse, isOversizedPageVision, normalizeEnabled, normalizeTargetLang, resultResponse, validateMessage } from "../shared/validation.js";
import { detectBlocksInWorker, type DetectWorkerLike } from "../content/detect-worker-client.js";
import type { DetectResult } from "../detect/detect.js";
import { createTranslationCache, type TranslationCache } from "./cache.js";
import { TranslationService } from "./translation-service.js";
import { DEFAULT_BRIDGE_TRANSLATE_BUDGET_MS, DEFAULT_HTTP_TRANSLATE_BUDGET_MS, providerTranslationBudgetMs } from "../shared/provider-timeouts.js";

const settings: ScannerSettings = { ...DEFAULT_SETTINGS, glossary: [...DEFAULT_SETTINGS.glossary], providerConfig: { ...DEFAULT_SETTINGS.providerConfig } };
let cache: TranslationCache = createTranslationCache();
let service = createTranslationService();
const activeTranslations = new Map<string, AbortController>();
const settingsReady = hydrateSettings();
const selectionMenu = "ml-translate-selection";

chrome.runtime.onInstalled?.addListener(() => {
  chrome.contextMenus.create({ id: selectionMenu, title: "翻译选中文字", contexts: ["selection"] }, () => {
    // Chrome may already have the menu after an extension reload.
    void chrome.runtime.lastError;
  });
});

chrome.contextMenus?.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== selectionMenu || tab?.id == null) return;
  const text = Array.from(info.selectionText?.trim() ?? "").slice(0, 500).join("");
  if (!text) return;
  await settingsReady;
  if (!settings.contextMenuEnabled) return;
  const tabId = tab.id;
  const requestId = crypto.randomUUID();
  const show = (state: "loading" | "success" | "error", translation: string) =>
    chrome.tabs.sendMessage(tabId, { type: "ML_SHOW_TEXT_TRANSLATION", requestId, state, text, translation },
      { frameId: info.frameId ?? 0 }).catch(() => undefined); // The frame may have navigated away.
  await show("loading", "正在翻译…");
  const openai = settings.provider === "openai";
  try {
    const translation = openai
      ? await new OpenAIProvider(openaiConfig()).translateText(text, settings.targetLang)
      : await new BridgeProvider(bridgeConfig()).translateText(text, settings.targetLang);
    if (settings.contextMenuEnabled) await show("success", translation);
  } catch (error) {
    const reason = error instanceof ProviderError && error.code === "PROVIDER_TIMEOUT" ? "请求超时"
      : openai ? "请检查 OpenAI 服务与密钥" : "请检查本地 Bridge 服务";
    if (settings.contextMenuEnabled) await show("error", `翻译失败：${reason}`);
  }
});

chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse: (response: MLResponse<unknown>) => void) => {
  const requestId = typeof message === "object" && message !== null && typeof (message as { requestId?: unknown }).requestId === "string" ? (message as { requestId: string }).requestId : "invalid";
  if (message && typeof message === "object" && "type" in message && message.type === "fetchImage" && "url" in message && typeof message.url === "string") {
    void fetchImage(message.url).then(sendResponse);
    return true;
  }
  if (!validateMessage(message)) {
    sendResponse(isOversizedPageVision(message) ? errorResponse(requestId, "IMAGE_TOO_LARGE", "Page image data URL exceeds 4 MiB")
      : errorResponse(requestId, "INVALID_MESSAGE", `Invalid Manga Lens message: ${describeMessageRejection(message)}`));
    return false;
  }
  void routeMessage(message).then(sendResponse).catch((error) => sendResponse(errorResponse(requestId, errorCode(error), safeErrorMessage(error), retryable(error))));
  return true;
});

chrome.storage?.onChanged?.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  let changed = false;
  for (const [key, value] of Object.entries(changes)) {
    if (key === "sourceLang" || !(key in settings)) continue;
    const next = value.newValue;
    if (key === "enabled") {
      settings.enabled = normalizeEnabled(next);
      if (!settings.enabled) for (const controller of activeTranslations.values()) controller.abort();
      continue;
    }
    if (key === "targetLang") settings.targetLang = normalizeTargetLang(next);
    else if (key === "glossary" && Array.isArray(next)) settings.glossary = next as ScannerSettings["glossary"];
    else if (key === "providerConfig" && next && typeof next === "object") {
      const config = next as ProviderConfig;
      settings.providerConfig = config.kind === "openai" ? { ...config, model: normalizeOpenAIModel(config.model) } : config;
    }
    else if (key === "openaiModel") (settings as unknown as Record<string, unknown>)[key] = normalizeOpenAIModel(next);
    else (settings as unknown as Record<string, unknown>)[key] = next;
    changed = true;
  }
  if (changed) {
    if (changes.provider || changes.providerConfig || changes.targetLang || changes.pageVisionFallback ||
        changes.imageTranslationEnabled || changes.openaiBaseUrl || changes.bridgeUrl) {
      for (const controller of activeTranslations.values()) controller.abort();
    }
    service = createTranslationService();
    void cache.clear();
  }
});

async function routeMessage(message: MLMessage): Promise<MLResponse<unknown>> {
  await settingsReady;
  switch (message.type) {
    case "ML_GET_SETTINGS": return resultResponse(message.requestId, publicSettings());
    case "ML_RECOGNIZE":
      if (!settings.enabled || !settings.imageTranslationEnabled) return resultResponse(message.requestId, []);
      return resultResponse(message.requestId, await recognizeLocal(message.payload.dataUrl));
    case "ML_PAGE_VISION": {
      if (!settings.enabled || !settings.imageTranslationEnabled || !settings.pageVisionFallback ||
          !settings.providerConfig.enabled) return resultResponse(message.requestId, null);
      const { requestId, payload } = message;
      if (payload.kind === "page-vision" && payload.provider && payload.provider !== settings.provider)
        return errorResponse(requestId, "STALE", "Translation mode changed", false);
      const image = payload.kind === "page-vision" ? payload.image_url.url : payload.dataUrl;
      const controller = new AbortController();
      activeTranslations.set(requestId, controller);
      try {
        const content = settings.provider === "bridge"
          ? await new BridgeProvider({ ...bridgeConfig(), timeoutMs: BRIDGE_PAGE_VISION_TIMEOUT_MS })
            .pageVision(image, settings.glossary, settings.targetLang, controller.signal)
          : await new OpenAIProvider({ ...openaiConfig(), timeoutMs: PAGE_VISION_TIMEOUT_MS })
            .pageVision(image, PAGE_VISION_PROMPT, settings.glossary, settings.targetLang, controller.signal);
        if (controller.signal.aborted) return errorResponse(requestId, "PROVIDER_TIMEOUT", "Page request aborted", false);
        return resultResponse(requestId, content);
      } finally {
        if (activeTranslations.get(requestId) === controller) activeTranslations.delete(requestId);
      }
    }
    case "ML_LOAD_IMAGE": return loadImage(message.requestId, message.payload.url);
    case "ML_DETECT_IMAGE": return detectImage(message.requestId, message.payload);
    case "ML_GET_STATE": return resultResponse(message.requestId, { pages: [] });
    case "ML_GET_METRICS": return resultResponse(message.requestId, { version: "0.2.0", provider: settings.provider, targetLang: settings.targetLang, pages: [], consoleErrors: [] });
    case "ML_TRANSLATE_IMAGE": return translateImage(message.requestId, message.payload);
    case "ML_CANCEL_TRANSLATE_IMAGE": return cancelTranslation(message.requestId);
    case "ML_RETRY_IMAGE": return errorResponse(message.requestId, "NOT_FOUND", "No failed provider state is stored in the background", false);
    case "ML_TOGGLE_IMAGE": return resultResponse(message.requestId, { pageId: message.payload.pageId, show: message.payload.show });
  }
}

async function detectImage(requestId: string, payload: DetectImagePayload): Promise<MLResponse<DetectResult>> {
  try {
    const imageData = { data: new Uint8ClampedArray(payload.data), width: payload.width, height: payload.height };
    const result = await detectBlocksInWorker(imageData, payload.options, createBackgroundDetectWorker);
    return resultResponse(requestId, result);
  } catch (error) {
    const code = detectErrorCode(error);
    return errorResponse(requestId, code, safeErrorMessage(error), code === "DETECT_TIMEOUT" || code === "DETECT_UNAVAILABLE");
  }
}

function createBackgroundDetectWorker(): DetectWorkerLike {
  const runtimeUrl = typeof chrome !== "undefined" && chrome.runtime?.getURL ? chrome.runtime.getURL("detect-worker.js") : undefined;
  if (!runtimeUrl || typeof Worker === "undefined") throw Object.assign(new Error("DETECT_WORKER_UNAVAILABLE"), { code: "DETECT_WORKER_UNAVAILABLE" });
  return new Worker(runtimeUrl) as unknown as DetectWorkerLike;
}

async function translateImage(requestId: string, request: ProviderRequest): Promise<MLResponse<unknown>> {
  if (!settings.enabled || !settings.imageTranslationEnabled || !settings.providerConfig.enabled)
    return errorResponse(requestId, "PROVIDER_REJECTED", "Image translation disabled", false);
  if (request.provider !== settings.provider) return errorResponse(requestId, "STALE", "Translation mode changed", false);
  const controller = new AbortController();
  activeTranslations.set(requestId, controller);
  try {
    const result = await service.translate({ ...request, requestId, sourceLang: settings.sourceLang }, controller.signal);
    return resultResponse(requestId, result);
  } catch (error) {
    return errorResponse(requestId, errorCode(error), safeErrorMessage(error), retryable(error));
  } finally {
    if (activeTranslations.get(requestId) === controller) activeTranslations.delete(requestId);
  }
}

function cancelTranslation(requestId: string): MLResponse<{ cancelled: boolean }> {
  const controller = activeTranslations.get(requestId);
  if (!controller) return resultResponse(requestId, { cancelled: false });
  controller.abort();
  return resultResponse(requestId, { cancelled: true });
}

function createTranslationService(): TranslationService {
  const bridge = bridgeConfig();
  const openai = openaiConfig();
  return new TranslationService({
    cache,
    providers: {
      bridge: new BridgeProvider(bridge),
      openai: new OpenAIProvider(openai)
    }
  });
}

function bridgeConfig(): BridgeProviderConfig {
  const configured = settings.providerConfig.kind === "bridge" ? settings.providerConfig : undefined;
  return {
    kind: "bridge",
    id: configured?.id ?? "bridge",
    baseUrl: configured?.baseUrl ?? settings.bridgeUrl,
    command: configured?.command ?? "codex",
    batchSize: configured?.batchSize ?? 1,
    concurrency: configured?.concurrency ?? configured?.batchConcurrency ?? 1,
    batchConcurrency: configured?.batchConcurrency ?? configured?.concurrency ?? 1,
    maxTextLength: configured?.maxTextLength ?? 12_000,
    timeoutMs: configured?.timeoutMs ?? 180_000,
    batchTimeoutMs: configured?.batchTimeoutMs ?? 60_000,
    translateBudgetMs: providerTranslationBudgetMs({ kind: "bridge", translateBudgetMs: configured?.translateBudgetMs ?? DEFAULT_BRIDGE_TRANSLATE_BUDGET_MS }),
    enabled: configured?.enabled ?? true
  };
}

function openaiConfig(): OpenAIProviderConfig {
  const configured = settings.providerConfig.kind === "openai" ? settings.providerConfig : undefined;
  return {
    kind: "openai",
    id: configured?.id ?? "openai",
    baseUrl: configured?.baseUrl ?? configured?.endpoint ?? settings.openaiBaseUrl,
    endpoint: configured?.endpoint,
    model: normalizeOpenAIModel(configured?.model ?? settings.openaiModel),
    batchSize: configured?.batchSize ?? 1,
    concurrency: configured?.concurrency ?? 3,
    batchConcurrency: configured?.batchConcurrency ?? 3,
    maxTextLength: configured?.maxTextLength ?? 12_000,
    timeoutMs: configured?.timeoutMs ?? 180_000,
    batchTimeoutMs: configured?.batchTimeoutMs ?? 90_000,
    translateBudgetMs: providerTranslationBudgetMs({ kind: "openai", translateBudgetMs: configured?.translateBudgetMs ?? DEFAULT_HTTP_TRANSLATE_BUDGET_MS }),
    enabled: configured?.enabled ?? true
  };
}

async function hydrateSettings(): Promise<void> {
  if (typeof chrome === "undefined" || !chrome.storage?.local) return;
  const stored = await chrome.storage.local.get(null);
  for (const [key, value] of Object.entries(stored)) {
    if (key === "sourceLang") continue;
    if (key === "enabled") settings.enabled = normalizeEnabled(value);
    else if (key === "targetLang") settings.targetLang = normalizeTargetLang(value);
    else if (key === "providerConfig" && value && typeof value === "object") {
      const config = value as ProviderConfig;
      settings.providerConfig = config.kind === "openai" ? { ...config, model: normalizeOpenAIModel(config.model) } : config;
    }
    else if (key === "openaiModel") (settings as unknown as Record<string, unknown>)[key] = normalizeOpenAIModel(value);
    else if (key === "glossary" && Array.isArray(value)) settings.glossary = value as ScannerSettings["glossary"];
    else if (key in settings) (settings as unknown as Record<string, unknown>)[key] = value;
  }
  service = createTranslationService();
}

function publicSettings(): Omit<ScannerSettings, "openaiApiKey" | "providerConfig"> & { providerConfig: Omit<ProviderConfig, "apiKey"> } {
  const { openaiApiKey: _openaiApiKey, providerConfig, ...rest } = settings;
  if (providerConfig.kind === "openai") {
    const { apiKey: _apiKey, ...safeProviderConfig } = providerConfig;
    return { ...rest, providerConfig: safeProviderConfig } as Omit<ScannerSettings, "openaiApiKey" | "providerConfig"> & { providerConfig: Omit<ProviderConfig, "apiKey"> };
  }
  return { ...rest, providerConfig } as Omit<ScannerSettings, "openaiApiKey" | "providerConfig"> & { providerConfig: Omit<ProviderConfig, "apiKey"> };
}

const MAX_FETCH_BYTES = 8 * 1024 * 1024;

async function fetchImage(url: string): Promise<MLResponse<{ base64: string }>> {
  const id = crypto.randomUUID();
  try {
    const target = new URL(url);
    if (!/^https?:$/.test(target.protocol) || target.username || target.password) {
      return errorResponse(id, "INVALID_MESSAGE", "Invalid image URL");
    }
    const response = await fetch(target.href, { credentials: "omit" });
    if (!response.ok) return errorResponse(id, "IMAGE_UNREADABLE", `Image request failed (${response.status})`, true);
    if (Number(response.headers.get("content-length")) > MAX_FETCH_BYTES) {
      await response.body?.cancel();
      return errorResponse(id, "IMAGE_UNREADABLE", "Image exceeds 8 MiB");
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > MAX_FETCH_BYTES) return errorResponse(id, "IMAGE_UNREADABLE", "Image exceeds 8 MiB");
    // Keep each spread below the engine's function argument limit.
    let binary = "";
    for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
    return resultResponse(id, { base64: btoa(binary) });
  } catch {
    return errorResponse(id, "IMAGE_UNREADABLE", "Image could not be fetched", true);
  }
}

async function loadImage(requestId: string, url: string): Promise<MLResponse<unknown>> {
  try {
    const response = await fetch(url, { credentials: "omit" });
    if (!response.ok) return errorResponse(requestId, "IMAGE_UNREADABLE", `Image request failed (${response.status})`, true);
    const blob = await response.blob();
    const dataUrl = await blobToDataUrl(blob);
    const size = await imageSize(blob);
    if (size.width > 4096 || size.height > 4096 || size.width * size.height > 16_000_000) return errorResponse(requestId, "IMAGE_UNREADABLE", "Image exceeds raster budget", false);
    return resultResponse(requestId, { dataUrl, width: size.width, height: size.height, contentType: blob.type || "image/png" });
  } catch {
    return errorResponse(requestId, "IMAGE_UNREADABLE", "Image could not be loaded", true);
  }
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("read failed"));
    reader.onload = () => resolve(String(reader.result));
    reader.readAsDataURL(blob);
  });
}

async function imageSize(blob: Blob): Promise<{ width: number; height: number }> {
  if (typeof createImageBitmap !== "function") throw new Error("Image decoder unavailable");
  const bitmap = await createImageBitmap(blob);
  const size = { width: bitmap.width, height: bitmap.height };
  bitmap.close();
  return size;
}

function errorCode(error: unknown): "SCHEMA_INVALID" | "PROVIDER_TIMEOUT" | "PROVIDER_REJECTED" | "RENDER_FAILED" {
  if (error instanceof ProviderError) return error.code === "SCHEMA_INVALID" || error.code === "PROVIDER_TIMEOUT" || error.code === "PROVIDER_REJECTED" ? error.code : "PROVIDER_REJECTED";
  return "SCHEMA_INVALID";
}
function detectErrorCode(error: unknown): ErrorCode {
  const code = error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : "DETECT_WORKER_ERROR";
  if (code === "DETECT_TIMEOUT") return code;
  if (code === "DETECT_UNAVAILABLE" || code === "DETECT_WORKER_UNAVAILABLE" || code === "DETECT_WORKER_ERROR") return "DETECT_UNAVAILABLE";
  return "DETECT_UNAVAILABLE";
}
function retryable(error: unknown): boolean { return error instanceof ProviderError ? error.retryable : false; }
function safeErrorMessage(error: unknown): string { return error instanceof Error ? error.message.slice(0, 256) : "Provider request failed"; }
