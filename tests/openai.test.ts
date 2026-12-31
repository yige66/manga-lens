import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OpenAIProvider } from "../src/providers/openai.js";
import { ProviderError } from "../src/shared/providers.js";
import { DEFAULT_OPENAI_MODEL, OPENAI_MODEL_FALLBACK } from "../src/shared/contracts.js";
import { makeRequest } from "./helpers/provider.js";

let server: Server;
let baseUrl = "";
let mode: "ok" | "rate" | "server" | "timeout" = "ok";
let calls = 0;
const requestedModels: string[] = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    calls += 1;
    if (mode === "timeout") {
      setTimeout(() => { response.writeHead(200, { "content-type": "application/json" }); response.end("{}"); }, 800);
      return;
    }
    if (mode === "rate" && calls === 1) {
      let body = "";
      request.on("data", (chunk) => { body += String(chunk); });
      request.on("end", () => {
        requestedModels.push(String((JSON.parse(body) as { model?: string }).model));
        response.writeHead(429, { "content-type": "application/json" });
        response.end('{"error":"rate"}');
      });
      return;
    }
    if (mode === "server") { response.writeHead(500, { "content-type": "application/json" }); response.end('{"error":"server"}'); return; }
    let body = "";
    request.on("data", (chunk) => { body += String(chunk); });
    request.on("end", () => {
      const parsed = JSON.parse(body) as { model?: string; messages?: Array<{ role?: string; content?: string }>; response_format?: unknown };
      requestedModels.push(String(parsed.model));
      expect(parsed.model).toBe(mode === "rate" && calls > 1 ? OPENAI_MODEL_FALLBACK : "mock-model");
      expect(parsed.messages).toHaveLength(2);
      expect(parsed.messages?.[0]?.content).toContain("location/name signs as a whole");
      expect(parsed.messages?.[0]?.content).toContain("Use the provided glossary mappings verbatim; never transliterate names when a glossary entry exists.");
      expect(parsed.messages?.[0]?.content).toContain("12 years running as 连续12年");
      expect(parsed.messages?.[0]?.content).toContain("now then as 那么");
      expect(parsed.messages?.[0]?.content).toMatch(/illegible|unreadable|cannot read/i);
      expect(parsed.messages?.[0]?.content).toMatch(/empty string/i);
      expect(parsed.response_format).toEqual({ type: "json_object" });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ entries: [{ id: 0, src: "Hello", zh: "你好" }] }) } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); });

function provider(timeoutMs = 250): OpenAIProvider {
  return new OpenAIProvider({ kind: "openai", id: "mock", baseUrl, model: "mock-model", batchSize: 1, concurrency: 1, maxTextLength: 12_000, timeoutMs, enabled: true }, { getApiKey: async () => "secret-test-key", retryDelayMs: 5 });
}

describe("OpenAI provider", () => {
  it("exports the gpt-6.2-sol default model", () => {
    expect(DEFAULT_OPENAI_MODEL).toBe("gpt-6.2-sol");
  });

  it("maps a 200 JSON response to ProviderResult", async () => {
    mode = "ok"; calls = 0;
    const result = await provider().translateImage(makeRequest("openai"));
    expect(result.entries[0].translatedText).toBe("你好");
    expect(calls).toBe(1);
  });

  it("retries a 429 once and succeeds", async () => {
    mode = "rate"; calls = 0; requestedModels.length = 0;
    const result = await provider().translateImage(makeRequest("openai"));
    expect(result.entries).toHaveLength(1);
    expect(calls).toBe(2);
    expect(requestedModels).toEqual(["mock-model", OPENAI_MODEL_FALLBACK]);
  });

  it("records model-fallback when the downgraded model succeeds", async () => {
    mode = "rate"; calls = 0; requestedModels.length = 0;
    const result = await provider().translateImage(makeRequest("openai"));
    expect(result.warning).toContain("model-fallback");
  });

  it("maps repeated 5xx to retryable PROVIDER_REJECTED", async () => {
    mode = "server"; calls = 0;
    await expect(provider().translateImage(makeRequest("openai"))).rejects.toMatchObject({ code: "PROVIDER_REJECTED", retryable: true });
    expect(calls).toBe(3);
  });

  it("maps timeout to retryable PROVIDER_TIMEOUT without leaking the key", async () => {
    mode = "timeout"; calls = 0;
    const error = await provider(20).translateImage(makeRequest("openai")).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(ProviderError);
    if (error instanceof ProviderError) {
      expect(error).toMatchObject({ code: "PROVIDER_TIMEOUT", retryable: true });
      expect(error.message).not.toContain("secret-test-key");
    }
  });});
