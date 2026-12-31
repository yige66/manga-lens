import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Exercise the real options click handler with browser and network boundaries stubbed.
class Control extends EventTarget {
  value = "";
  checked = false;
  disabled = false;
  hidden = false;
  placeholder = "";
  textContent = "";
  dataset: Record<string, string> = {};
}

let controls: Map<string, Control>;
let request: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  vi.resetModules();
  controls = new Map();
  const documentEvents = new EventTarget();
  vi.stubGlobal("document", {
    body: { style: { setProperty: vi.fn() } },
    querySelector: (selector: string) => {
      if (!controls.has(selector)) controls.set(selector, new Control());
      return controls.get(selector);
    },
    querySelectorAll: () => [],
    addEventListener: documentEvents.addEventListener.bind(documentEvents),
  });
  vi.stubGlobal("chrome", {
    runtime: { getURL: (path: string) => path },
    storage: {
      local: { get: vi.fn().mockResolvedValue({ provider: "openai" }) },
      onChanged: { addListener: vi.fn() },
    },
  });
  request = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", request);
  await import("../src/options/index.js");
  controls.get("#openaiBaseUrl")!.value = "https://api.deepseek.com/";
  controls.get("#openaiModel")!.value = "deepseek-chat";
  controls.get("#openaiApiKey")!.value = "test-key";
});

afterEach(() => { vi.unstubAllGlobals(); });

async function clickTest(): Promise<void> {
  controls.get("#testConnection")!.dispatchEvent(new Event("click"));
  await vi.waitFor(() => expect(controls.get("#testConnection")!.disabled).toBe(false));
}

it("sends the current key and model in a minimal authenticated completion request", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  try {
    await clickTest();
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("https://api.deepseek.com/chat/completions", expect.objectContaining({
      method: "POST",
      credentials: "omit",
      headers: { Authorization: "Bearer test-key", "Content-Type": "application/json" },
      body: JSON.stringify({ model: "deepseek-chat", messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false }),
    }));
    expect(timeout).toHaveBeenCalledWith(15_000);
    expect(controls.get("#connection")!.textContent).toBe("连接成功");
  } finally {
    timeout.mockRestore();
  }
});

it("explains an invalid API key when the completion endpoint returns 401", async () => {
  request.mockResolvedValue(new Response("Unauthorized", { status: 401 }));
  await clickTest();
  expect(controls.get("#connection")!.textContent).toBe("连接失败（401）：API Key 无效");
  expect(controls.get("#connection")!.dataset.state).toBe("error");
});

it("does not request when the current key input is empty", async () => {
  controls.get("#openaiApiKey")!.value = "";
  await clickTest();
  expect(request).not.toHaveBeenCalled();
  expect(controls.get("#connection")!.textContent).toBe("请先填写 API Key");
  expect(controls.get("#connection")!.dataset.state).toBe("error");
});
