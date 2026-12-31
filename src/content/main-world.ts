import type { MangaLensDebug, MetricsReport, PageState } from "../shared/contracts.js";

const CHANNEL = "manga-lens-debug-v1";
type Snapshot = { state: { pages: PageState[]; autoQueue: number; scannerSweeps: number; scannerMissed: number }; metrics: MetricsReport };
type Pending = { resolve: (value: unknown) => void; reject: (reason?: unknown) => void };
const pending = new Map<string, Pending>();
let enabled = false;
let sequence = 0;
let handshakeTimer: ReturnType<typeof setInterval> | undefined;

function handshake(): void { window.postMessage({ channel: CHANNEL, kind: "HELLO" }, "*"); }
handshake();
handshakeTimer = setInterval(handshake, 250);
setTimeout(() => { if (handshakeTimer) { clearInterval(handshakeTimer); handshakeTimer = undefined; } }, 10_000);

let snapshot: Snapshot = {
  state: { pages: [], autoQueue: 0, scannerSweeps: 0, scannerMissed: 0 },
  metrics: { version: "0.2.0", provider: "bridge", targetLang: "zh-CN", scannerSweeps: 0, scannerMissed: 0, pages: [], consoleErrors: [] }
};

window.addEventListener("message", (event) => {
  if (event.source !== window || !event.data || event.data.channel !== CHANNEL) return;
  const message = event.data as { kind?: string; requestId?: string; debug?: boolean; snapshot?: Snapshot; ok?: boolean; value?: unknown; error?: string };
  if (message.kind === "CONFIG") {
    enabled = message.debug === true;
    if (handshakeTimer) { clearInterval(handshakeTimer); handshakeTimer = undefined; }
    if (enabled) installApi();
    else { delete window.__mangaLens; for (const request of pending.values()) request.reject(new Error("Debug API disabled")); pending.clear(); }
    return;
  }
  if (message.kind === "SNAPSHOT" && message.snapshot) { snapshot = clone(message.snapshot); return; }
  if (message.kind === "RESPONSE" && typeof message.requestId === "string") {
    const request = pending.get(message.requestId);
    if (!request) return;
    pending.delete(message.requestId);
    if (message.ok) request.resolve(message.value);
    else request.reject(new Error(typeof message.error === "string" ? message.error : "Debug request failed"));
  }
});

function installApi(): void {
  if (window.__mangaLens) return;
  const api: MangaLensDebug = {
    version: "0.2.0",
    translateImage: (index) => request("translateImage", [index]) as Promise<string>,
    getState: () => clone(snapshot.state),
    toggle: (pageId) => { void request("toggle", [pageId]).catch(() => undefined); },
    metrics: () => clone(snapshot.metrics)
  };
  window.__mangaLens = api;
}

function request(method: "translateImage" | "toggle", args: unknown[]): Promise<unknown> {
  if (!enabled) return Promise.reject(new Error("Debug API disabled"));
  const requestId = `debug-${Date.now()}-${sequence++}`;
  const promise = new Promise<unknown>((resolve, reject) => pending.set(requestId, { resolve, reject }));
  window.postMessage({ channel: CHANNEL, kind: "REQUEST", requestId, method, args }, "*");
  return promise;
}

function clone<T>(value: T): T {
  return typeof structuredClone === "function" ? structuredClone(value) : JSON.parse(JSON.stringify(value)) as T;
}
