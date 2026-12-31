import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync } from "node:fs";
import { BridgeProvider } from "../src/providers/bridge.js";
import { once } from "node:events";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeRequest } from "./helpers/provider.js";

let bridge: ChildProcessWithoutNullStreams;
let baseUrl = "";
const tempDir = "tmp/bridge-tests";
const stubPath = "tests/fixtures/bridge-stub.mjs";

beforeAll(async () => {
  mkdirSync(tempDir, { recursive: true });
  bridge = spawn(process.execPath, ["bridge/server.mjs"], { cwd: process.cwd(), env: { ...process.env, MLBRIDGE_PORT: "0", MLBRIDGE_STUB: stubPath, MLBRIDGE_TMP: tempDir }, stdio: "pipe" });
  let output = "";
  bridge.stdout.setEncoding("utf8");
  bridge.stdout.on("data", (chunk) => { output += chunk; });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`bridge did not start: ${output}`)), 5_000);
    const check = () => { const match = output.match(/LISTEN (\d+)/); if (!match) return; clearTimeout(timer); baseUrl = `http://127.0.0.1:${match[1]}`; resolve(); };
    bridge.stdout.on("data", check);
    bridge.once("error", reject);
  });
});

afterAll(async () => {
  bridge.kill();
  await once(bridge, "exit").catch(() => undefined);
});

async function post(payload: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(`${baseUrl}/translate`, { method: "POST", headers: { "content-type": "application/json", origin: "chrome-extension://abcdefghijklmnop" }, body: JSON.stringify(payload) });
  return { status: response.status, body: await response.json() };
}

describe("local bridge", () => {
  it("translates a whole page with the same language, glossary and normalized boxes", async () => {
    const { image, glossary } = makeRequest("bridge");
    const response = await fetch(`${baseUrl}/page-vision`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ dataUrl: image.dataUrl, sourceLang: "auto", targetLang: "ja", glossary }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ lines: [{ en: "Hello", zh: "こんにちは", box: [715, 512, 88, 117] }] });
    const provider = new BridgeProvider({ kind: "bridge", id: "test", baseUrl, batchSize: 1, concurrency: 1,
      maxTextLength: 12000, timeoutMs: 5000, enabled: true });
    const result = await provider.pageVision(image.dataUrl, glossary, "ja");
    expect(result).toMatchObject({ status: 200, content: { lines: [{ en: "Hello", zh: "こんにちは", box: [715, 512, 88, 117] }] } });
  });

  it("rejects invalid page images and malformed dictionaries before invoking the model", async () => {
    const { image } = makeRequest();
    for (const payload of [{ dataUrl: "https://example.test/page.png" }, { dataUrl: image.dataUrl, glossary: [null] },
      { dataUrl: image.dataUrl, sourceLang: {} }, { dataUrl: "data:image/png;base64,!!" }]) {
      const response = await fetch(`${baseUrl}/page-vision`, { method: "POST", body: JSON.stringify(payload) });
      expect(response.status).toBe(400);
      expect((await response.json()).error.code).toBe("SCHEMA_INVALID");
    }
  });

  it("forwards a transcribed but untranslated cell for repair through the HTTP adapter", async () => {
    const request = makeRequest("bridge");
    const provider = new BridgeProvider({ kind: "bridge", id: "test", baseUrl, batchSize: 1, concurrency: 1,
      maxTextLength: 12000, timeoutMs: 5000, enabled: true });
    const result = await provider.translateImage({ ...request, blocks: [{ ...request.blocks[0], sourceText: "WAIT!" }] });
    expect(result.uncoveredBlocks).toEqual([0]);
    expect(result.skippedSources).toEqual({ 0: "WAIT!" });
    expect(result.entries).toEqual([]);
  });

  it("translates text without an image and rejects invalid selections", async () => {
    const translate = (text: string) => fetch(`${baseUrl}/translate-text`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text })
    });
    expect(await (await translate("Hello")).json()).toEqual({ translation: "你好" });
    expect((await translate(" ")).status).toBe(400);
    expect((await translate("a".repeat(501))).status).toBe(400);
  });

  it("returns one-page stub JSON as a validated ProviderResult", async () => {
    const response = await post(makeRequest("bridge"));
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ version: "1", pageId: "page-1", provider: "bridge", cached: false });
    expect(response.body.entries[0]).toMatchObject({ blockId: 0, translatedText: "你好" });
    expect(response.body.warning).toContain("invalid-provider-id:99");
  });

  it("rejects an oversized repair transcript before model invocation", async () => {
    const response = await post({ ...makeRequest("bridge"), pageContext: "a".repeat(4097) });
    expect(response.status).toBe(400);
  });

  it("passes the chosen language and the options glossary to the local model for images and selections", async () => {
    const result = await post({ ...makeRequest("bridge"), targetLang: "ja" });
    expect(result.body.entries[0].translatedText).toBe("こんにちは");
    const text = await fetch(`${baseUrl}/translate-text`, {
      method: "POST", body: JSON.stringify({ text: "Hello", sourceLang: "auto", targetLang: "ja" })
    });
    expect(await text.json()).toEqual({ translation: "こんにちは" });
    expect((await post({ ...makeRequest("bridge"), targetLang: "x".repeat(65) })).status).toBe(400);
  });

  it("rejects invalid request shapes before invoking the model", async () => {
    const response = await post({ ...makeRequest("bridge"), blocks: [{ ...makeRequest("bridge").blocks[0], rect: { x: 20, y: 20, w: 20, h: 20 } }] });
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe("SCHEMA_INVALID");
    for (const glossary of [[null], [{ from: "name", to: "x".repeat(257) }], "x=y"]) {
      const invalid = await post({ ...makeRequest("bridge"), glossary });
      expect(invalid.status).toBe(400);
      expect(invalid.body.error.code).toBe("SCHEMA_INVALID");
    }
  });

  it("classifies a model-omitted block as uncovered for retry", async () => {
    const request = makeRequest("bridge");
    const secondBlock = { ...request.blocks[0], id: 1, rect: { x: 8, y: 4, w: 24, h: 16 }, normalizedBox: [250, 125, 750, 500], strokeMask: { ...request.blocks[0].strokeMask, bounds: { x: 8, y: 4, w: 24, h: 16 } } };
    const response = await post({ ...request, blocks: [request.blocks[0], secondBlock] });
    expect(response.status).toBe(200);
    expect(response.body.skippedBlocks).toEqual([]);
    expect(response.body.uncoveredBlocks).toEqual([1]);
  });});
