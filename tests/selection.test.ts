import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function background(provider = "bridge") {
  const installed = vi.fn(), clicked = vi.fn(), create = vi.fn();
  const sendMessage = vi.fn().mockResolvedValue(undefined);
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("chrome", {
    runtime: { onInstalled: { addListener: installed }, onMessage: { addListener: vi.fn() } },
    contextMenus: { create, onClicked: { addListener: clicked } },
    storage: { local: { get: async () => ({ provider, openaiApiKey: "fixture" }) } },
    tabs: { sendMessage }
  });
  await import("../src/background/index.js");
  const click = (selectionText: string) => clicked.mock.calls[0][0](
    { menuItemId: "ml-translate-selection", frameId: 3, selectionText }, { id: 7 });
  return { installed, create, click, fetch, sendMessage };
}

it("registers a selection-only menu at install and ignores blank text", async () => {
  const { installed, create, click, fetch } = await background();
  installed.mock.calls[0][0]();
  expect(create.mock.calls[0][0]).toEqual({ id: "ml-translate-selection", title: "翻译选中文字", contexts: ["selection"] });
  await click("  ");
  expect(fetch).not.toHaveBeenCalled();
});

it("uses text-only OpenAI chat and sends only the translation to the selecting frame", async () => {
  const { click, fetch, sendMessage } = await background("openai");
  fetch.mockResolvedValue(Response.json({ choices: [{ message: { content: " 你好 " } }] }));
  await click("Hello");
  const body = JSON.parse(fetch.mock.calls[0][1].body);
  expect(body.messages).toEqual([{ role: "system", content: expect.stringMatching(/only the translation/i) }, { role: "user", content: "Hello" }]);
  expect(sendMessage).toHaveBeenCalledWith(7, { type: "ML_SHOW_TEXT_TRANSLATION", text: "Hello", translation: "你好" }, { frameId: 3 });
});

it("posts at most 500 characters to the bridge and handles transport failures", async () => {
  const { click, fetch, sendMessage } = await background();
  fetch.mockResolvedValueOnce(Response.json({ translation: "你好" }));
  await click("字".repeat(501));
  expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:8787/translate-text", expect.objectContaining({ method: "POST", body: JSON.stringify({ text: "字".repeat(500) }) }));
  expect(sendMessage.mock.calls[0][1].translation).toBe("你好");
  fetch.mockRejectedValueOnce(new Error("private details"));
  await click("Hello");
  expect(sendMessage.mock.calls[1][1].translation).toMatch(/^翻译失败：.+/);
  expect(sendMessage.mock.calls[1][1].translation).not.toContain("private details");
});

it("renders a received translation as text for 20 seconds", async () => {
  const { installTextCard } = await import("../src/content/text-card.js");
  vi.useFakeTimers();
  const listener = vi.fn(), append = vi.fn(), remove = vi.fn();
  vi.stubGlobal("chrome", { runtime: { onMessage: { addListener: listener } } });
  vi.stubGlobal("window", { innerWidth: 800, innerHeight: 600 });
  vi.stubGlobal("document", {
    getSelection: () => null, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    createElement: () => ({ style: {}, setAttribute: vi.fn(), addEventListener: vi.fn(), append: vi.fn(), remove, offsetHeight: 60, offsetWidth: 320 })
  });
  installTextCard({ mount: vi.fn(), shadow: { append } } as any, () => true);
  listener.mock.calls[0][0]({ type: "ML_SHOW_TEXT_TRANSLATION", text: "Hi", translation: "<你好>" });
  const card = append.mock.calls[0][0];
  expect(card.textContent).toBe("<你好>");
  vi.advanceTimersByTime(19999);
  expect(remove).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(remove).toHaveBeenCalledOnce();
});
