import { afterEach, expect, it, vi } from "vitest";
import { makeRequest } from "./helpers/provider.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function background(provider = "bridge", targetLang = "zh-CN") {
  const installed = vi.fn(), clicked = vi.fn(), create = vi.fn();
  const messages = vi.fn(), changed = vi.fn();
  const sendMessage = vi.fn().mockResolvedValue(undefined);
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("chrome", {
    runtime: { onInstalled: { addListener: installed }, onMessage: { addListener: messages } },
    contextMenus: { create, onClicked: { addListener: clicked } },
    storage: { local: { get: async () => ({ enabled: true, provider, openaiApiKey: "fixture", targetLang, sourceLang: "fr" }) }, onChanged: { addListener: changed } },
    tabs: { sendMessage }
  });
  await import("../src/background/index.js");
  const click = (selectionText: string) => clicked.mock.calls[0][0](
    { menuItemId: "ml-translate-selection", frameId: 3, selectionText }, { id: 7 });
  const request = (type: string, payload?: unknown) => new Promise<{ ok: boolean; payload: { sourceLang: string } }>(respond =>
    messages.mock.calls[0][0]({ type, version: "1", requestId: "settings", payload }, {}, respond));
  return { installed, create, click, fetch, sendMessage, request, changed };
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
  expect(body.messages[0].content).toContain('"sourceLang":"auto","targetLang":"zh-CN"');
  expect(sendMessage).toHaveBeenCalledTimes(2);
  const pending = sendMessage.mock.calls[0][1];
  expect(pending).toMatchObject({ type: "ML_SHOW_TEXT_TRANSLATION", state: "loading", requestId: expect.any(String) });
  expect(sendMessage.mock.invocationCallOrder[0]).toBeLessThan(fetch.mock.invocationCallOrder[0]);
  expect(sendMessage).toHaveBeenNthCalledWith(2, 7, {
    type: "ML_SHOW_TEXT_TRANSLATION", state: "success", text: "Hello", translation: "你好", requestId: pending.requestId
  }, { frameId: 3 });
});

it("keeps automatic source detection even with legacy storage and live changes", async () => {
  const { request, changed } = await background();
  expect((await request("ML_GET_SETTINGS")).payload.sourceLang).toBe("auto");
  changed.mock.calls[0][0]({ sourceLang: { newValue: "ja" } }, "local");
  expect((await request("ML_GET_SETTINGS")).payload.sourceLang).toBe("auto");
});

it("uses the default after a malformed language update and retains custom targets verbatim", async () => {
  const { request, changed } = await background("bridge", "x-comic");
  expect((await request("ML_GET_SETTINGS")).payload).toMatchObject({ targetLang: "x-comic" });
  changed.mock.calls[0][0]({ targetLang: { newValue: {} } }, "local");
  expect((await request("ML_GET_SETTINGS")).payload).toMatchObject({ targetLang: "zh-CN" });
});

it("uses the chosen target and automatic source in crop and whole-page requests", async () => {
  const { request, fetch } = await background("openai", "ja");
  fetch.mockResolvedValueOnce(Response.json({ entries: [{ id: 0, src: "Hello", zh: "こんにちは" }] }))
    .mockResolvedValueOnce(Response.json({ lines: [] }));
  const image = { ...makeRequest("openai"), targetLang: "ja", sourceLang: "fr" };
  expect((await request("ML_TRANSLATE_IMAGE", image)).ok).toBe(true);
  expect((await request("ML_PAGE_VISION", { dataUrl: image.image.dataUrl })).ok).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(2);
  for (const [, init] of fetch.mock.calls) {
    const [system, user] = JSON.parse(init.body).messages;
    expect(JSON.parse(user.content[0].text)).toMatchObject({ sourceLang: "auto", targetLang: "ja" });
    expect(system.content).toContain("targetLang");
    expect(system.content).not.toMatch(/Simplified Chinese|连续12年/);
  }
});

it("posts at most 500 characters to the bridge and handles transport failures", async () => {
  const { click, fetch, sendMessage } = await background("bridge", "zh-TW");
  fetch.mockResolvedValueOnce(Response.json({ translation: "你好" }));
  await click("字".repeat(501));
  expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:8787/translate-text", expect.objectContaining({ method: "POST" }));
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ text: "字".repeat(500), sourceLang: "auto", targetLang: "zh-TW" });
  expect(sendMessage.mock.calls[1][1].translation).toBe("你好");
  fetch.mockRejectedValueOnce(new Error("private details"));
  await click("Hello");
  expect(sendMessage.mock.calls[3][1]).toMatchObject({ state: "error", translation: expect.stringMatching(/^翻译失败：.+/) });
  expect(sendMessage.mock.calls[3][1].translation).not.toContain("private details");
});

async function cardFixture() {
  const { installTextCard } = await import("../src/content/text-card.js");
  vi.useFakeTimers();
  const listener = vi.fn(), append = vi.fn();
  const clicks = new EventTarget();
  vi.stubGlobal("chrome", { runtime: { onMessage: { addListener: listener } } });
  vi.stubGlobal("window", Object.assign(new EventTarget(), { innerWidth: 360, innerHeight: 600 }));
  vi.stubGlobal("document", Object.assign(clicks, {
    getSelection: () => ({ rangeCount: 1, isCollapsed: false, getRangeAt: () => ({
      getBoundingClientRect: () => ({ left: 300, top: 520, bottom: 540 })
    }) }),
    createElement: () => Object.assign(new EventTarget(), {
      style: {}, setAttribute: vi.fn(), append: vi.fn(), remove: vi.fn(), offsetHeight: 100, offsetWidth: 320
    })
  }));
  const dismiss = installTextCard({ mount: vi.fn(), setCardBounds: vi.fn(), shadow: { append } } as any, () => true);
  const send = (translation: string, state?: string, requestId?: string) =>
    listener.mock.calls[0][0]({ type: "ML_SHOW_TEXT_TRANSLATION", text: "Hi", translation, state, requestId });
  return { send, append, dismiss, clicks };
}

it("anchors a named, closable status above an edge selection and renders literal text for 20 seconds", async () => {
  const { send, append } = await cardFixture();
  send("<你好>");
  const card = append.mock.calls[0][0];
  expect(card.setAttribute).toHaveBeenCalledWith("role", "status");
  expect(card.setAttribute).toHaveBeenCalledWith("data-state", "success");
  const [title, body, close] = card.append.mock.calls[0];
  expect(title.textContent).toBe("划词翻译");
  expect(body.textContent).toBe("<你好>");
  expect(close.type).toBe("button");
  expect(close.setAttribute).toHaveBeenCalledWith("aria-label", "关闭译文");
  expect(card.style).toMatchObject({ left: "32px", top: "412px" });
  vi.advanceTimersByTime(19999);
  expect(card.remove).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(card.remove).toHaveBeenCalledOnce();
});

it("updates the loading card in place, gives the result its own timeout and ignores stale replies", async () => {
  const { send, append } = await cardFixture();
  send("正在翻译…", "loading", "a");
  send("正在翻译…", "loading", "b");
  const card = append.mock.calls[1][0];
  expect(card.setAttribute).toHaveBeenCalledWith("data-state", "loading");
  vi.advanceTimersByTime(15000);
  send("旧译文", "success", "a");
  send("翻译失败：请求超时", "error", "b");
  expect(append).toHaveBeenCalledTimes(2);
  expect(card.setAttribute).toHaveBeenCalledWith("data-state", "error");
  const [title, body, close] = card.append.mock.calls[0];
  expect(title.textContent).toBe("翻译失败");
  expect(body.textContent).toBe("请求超时");
  vi.advanceTimersByTime(5001);
  expect(card.remove).not.toHaveBeenCalled();
  close.dispatchEvent(new Event("click"));
  expect(card.remove).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("never reopens a dismissed request and accepts the previous untagged failure message", async () => {
  const { send, append, clicks, dismiss } = await cardFixture();
  send("正在翻译…", "loading", "first");
  clicks.dispatchEvent(new Event("click"));
  send("迟到的译文", "success", "first");
  expect(append).toHaveBeenCalledOnce();
  send("翻译失败：请检查本地 Bridge 服务");
  expect(append.mock.calls[1][0].setAttribute).toHaveBeenCalledWith("data-state", "error");
  send("翻译失败：原文中的台词", "success");
  expect(append.mock.calls[2][0].setAttribute).toHaveBeenCalledWith("data-state", "success");
  dismiss();
  expect(vi.getTimerCount()).toBe(0);
});
