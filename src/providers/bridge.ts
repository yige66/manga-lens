import { DEFAULT_SETTINGS, type BridgeProviderConfig, type ProviderRequest, type ProviderResult } from "../shared/contracts.js";
import { ProviderError, type ImageProvider } from "../shared/providers.js";
import { validateConfig } from "../shared/validation.js";
import { normalizeProviderPayload } from "./response.js";
import type { PageVisionResponse } from "./openai.js";

export interface BridgeProviderDeps {
  fetchImpl?: typeof fetch;
}

export class BridgeProvider implements ImageProvider {
  readonly id: string;
  readonly kind = "bridge" as const;
  private readonly config: BridgeProviderConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(config: BridgeProviderConfig, deps: BridgeProviderDeps = {}) {
    this.config = config;
    this.id = config.id;
    this.fetchImpl = (deps.fetchImpl ?? fetch).bind(globalThis);
    if (!validateConfig(config) || !config.baseUrl) throw new ProviderError("PROVIDER_REJECTED", "Invalid bridge configuration", false);
  }

  validateConfig(config: BridgeProviderConfig): boolean { return validateConfig(config); }

  async translateText(text: string, targetLang = DEFAULT_SETTINGS.targetLang): Promise<string> {
    const response = await this.fetchImpl(`${this.config.baseUrl!.replace(/\/$/, "")}/translate-text`, {
      method: "POST", headers: { "content-type": "application/json" }, credentials: "omit",
      body: JSON.stringify({ text, sourceLang: DEFAULT_SETTINGS.sourceLang, targetLang }), signal: AbortSignal.timeout(this.config.timeoutMs)
    });
    const payload = await readJson(response);
    if (!response.ok) throw errorFromHttp(response.status, payload);
    if (!payload || typeof payload !== "object" || !("translation" in payload) || typeof payload.translation !== "string" || !payload.translation.trim()) {
      throw new ProviderError("SCHEMA_INVALID", "Missing translation", false);
    }
    return payload.translation.trim();
  }

  async translateImage(request: ProviderRequest, signal?: AbortSignal): Promise<ProviderResult> {
    const { payload } = await this.postImage("/translate", request, signal);
    return normalizeProviderPayload(payload, request);
  }

  /** Send just the raster and translation settings. The local service owns
   * the prompt; a page cannot supply arbitrary instructions to the local CLI. */
  async pageVision(dataUrl: string, glossary: ProviderRequest["glossary"], targetLang = DEFAULT_SETTINGS.targetLang,
    signal?: AbortSignal): Promise<PageVisionResponse> {
    const { payload, status } = await this.postImage("/page-vision", {
      dataUrl, sourceLang: DEFAULT_SETTINGS.sourceLang, targetLang, glossary
    }, signal);
    if (!payload || typeof payload !== "object" || !("lines" in payload) || !Array.isArray(payload.lines)) {
      throw new ProviderError("SCHEMA_INVALID", "Missing page regions", false);
    }
    return { endpoint: "/page-vision", model: "bridge", status, responseHead: "", finishReason: null, content: payload };
  }

  private async postImage(path: "/translate" | "/page-vision", body: object, signal?: AbortSignal) {
    if (signal?.aborted) throw new ProviderError("PROVIDER_TIMEOUT", "Bridge request aborted", false);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, this.config.timeoutMs));
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const response = await this.fetchImpl(`${(this.config.baseUrl ?? "").replace(/\/$/, "")}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
        credentials: "omit"
      });
      const payload = await readJson(response);
      if (!response.ok) throw errorFromHttp(response.status, payload);
      return { payload, status: response.status };
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      if (isAbort(error, controller)) throw new ProviderError("PROVIDER_TIMEOUT", "Bridge request timed out", true);
      throw new ProviderError("PROVIDER_REJECTED", `Bridge request failed: ${String(error).slice(0, 160)}`, true);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return {};
  try { return JSON.parse(text); } catch { throw new ProviderError("SCHEMA_INVALID", "Bridge response is not JSON", false, response.status); }
}

function errorFromHttp(status: number, payload: unknown): ProviderError {
  const message = payload && typeof payload === "object" && typeof (payload as { error?: { message?: unknown } }).error?.message === "string" ? String((payload as { error: { message: string } }).error.message) : `Bridge HTTP ${status}`;
  if (status === 408 || status === 504) return new ProviderError("PROVIDER_TIMEOUT", "Bridge request timed out", true, status);
  return new ProviderError("PROVIDER_REJECTED", message.slice(0, 256), status === 429 || status >= 500, status);
}

function isAbort(error: unknown, controller: AbortController): boolean {
  return controller.signal.aborted || error instanceof DOMException && error.name === "AbortError";
}
