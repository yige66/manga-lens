import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../src/shared/contracts.js";

// Run the actual options listeners. Only the DOM and extension storage are local doubles.
class Field extends EventTarget {
  id = "";
  value = "";
  textContent = "";
  disabled = false;
  hidden = false;
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  children: Field[] = [];
  style = { setProperty: vi.fn() };
  append(...children: Field[]) { this.children.push(...children); }
  replaceChildren(...children: Field[]) { this.children = children; }
  setAttribute(key: string, value: string) { this.attributes.set(key, value); }
  removeAttribute(key: string) { this.attributes.delete(key); }
  toggleAttribute(key: string, value: boolean) { if (value) this.setAttribute(key, ""); else this.removeAttribute(key); }
  getBoundingClientRect() { return { top: 300, bottom: 344 }; }
  focus = vi.fn();
  select = vi.fn();
  scrollIntoView = vi.fn();
  click() { this.dispatchEvent(new Event("click")); }
}

async function options(targetLang: unknown) {
  vi.resetModules();
  const fields = new Map<string, Field>();
  const field = (id: string) => {
    if (!fields.has(id)) fields.set(id, new Field());
    return fields.get(id)!;
  };
  const set = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { setTimeout, clearTimeout, innerHeight: 700 }));
  vi.stubGlobal("document", Object.assign(new EventTarget(), {
    querySelector: field, querySelectorAll: () => [], createElement: () => new Field()
  }));
  vi.stubGlobal("chrome", {
    runtime: { getURL: (path: string) => path },
    storage: { local: { get: async () => ({ targetLang, sourceLang: "ja" }), set }, onChanged: { addListener: vi.fn() } }
  });
  await import("../src/options/index.js");
  const input = field("#targetLang");
  const list = field("#languageList");
  const type = (query: string) => {
    input.value = query;
    input.dispatchEvent(new Event("input"));
    return list.children.map(option => option.dataset.code);
  };
  const key = (key: string, isComposing = false) =>
    !input.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), { key, isComposing }));
  const save = () => { field("#save").click(); return set.mock.calls[0][0]; };
  return { input, list, type, key, save, field };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("labels an editable listbox combobox and only describes automatic source detection", () => {
  const html = readFileSync(new URL("../src/options/options.html", import.meta.url), "utf8");
  const input = html.match(/<input [^>]*id="targetLang"[^>]*>/)?.[0];
  for (const attr of ['role="combobox"', 'aria-autocomplete="list"', 'aria-expanded="false"', 'aria-controls="languageList"']) {
    expect(input).toContain(attr);
  }
  expect(html).toMatch(/<[^>]*id="languageList"[^>]*role="listbox"[^>]*hidden/);
  expect(html).toMatch(/<ul [^>]*id="languageList"[^>]*tabindex="-1"/);
  expect(html).toMatch(/原文[^<]*自动识别/);
  expect(html).not.toMatch(/<(input|select)[^>]*sourceLang/i);
  expect(DEFAULT_SETTINGS.sourceLang).toBe("auto");
});

it("searches Chinese, English, native names and codes, including partial and accent-free input", async () => {
  const { type } = await options("zh-CN");
  expect(type("")).toEqual(expect.arrayContaining(["zh-CN", "zh-TW", "en", "ja", "ko", "fr", "de", "es", "ru", "pt", "it", "ar", "th", "vi"]));
  expect(type("繁")).toEqual(["zh-TW"]);
  expect(type(" ZH ")).toEqual(["zh-CN", "zh-TW"]);
  expect(type("zh_tw")).toEqual(["zh-TW"]);
  expect(type("eNgLisH")).toEqual(["en"]);
  expect(type("ja")).toEqual(["ja"]);
  expect(type("韩语")).toEqual(["ko"]);
  expect(type("日本語")).toEqual(["ja"]);
  expect(type("francais")).toEqual(["fr"]);
  expect(type("viet")).toEqual(["vi"]);
  expect(type("中文")).toEqual(["zh-CN", "zh-TW"]);
  expect(type("한국어")).toEqual(["ko"]);
  expect(type("العربية")).toEqual(["ar"]);
});

it("ranks exact codes ahead of name fragments and commits them directly on Enter", async () => {
  const { type, key, input } = await options("zh-CN");
  for (const code of ["es", "en", "de", "it", "th", "fr", "ar", "pt", "ko", "vi", "ru"]) {
    expect(type(code)[0]).toBe(code);
    key("Enter");
    expect(input.value).toBe(code);
  }
});

it.each(["vi", "x-my-language"])("keeps %s when Enter confirms an untouched picker", async value => {
  const { input, key, save, field } = await options(value);
  input.click();
  key("Enter");
  expect(input.value).toBe(value);
  expect(field("#status").textContent).toBe("");
  expect(save().targetLang).toBe(value);
});

it("moves the active descendant without stealing focus, then saves the selected code and auto", async () => {
  const { input, list, type, key, save, field } = await options("en");
  expect(input.value).toBe("en");
  type("zh");
  expect(input.attributes.get("aria-expanded")).toBe("true");
  expect(key("Enter", true)).toBe(false);
  expect(key("ArrowDown")).toBe(true);
  expect(input.attributes.get("aria-activedescendant")).toBe(list.children[0].id);
  expect(key("ArrowDown")).toBe(true);
  expect(list.children[1].attributes.get("aria-selected")).toBe("true");
  expect(key("ArrowUp")).toBe(true);
  expect(list.children[0].attributes.get("aria-selected")).toBe("true");
  key("ArrowDown");
  expect(key("Enter")).toBe(true);
  expect(input.value).toBe("zh-TW");
  expect(list.hidden).toBe(true);
  expect(input.attributes.has("aria-activedescendant")).toBe(false);
  expect(input.attributes.get("aria-expanded")).toBe("false");
  expect(field("#status").textContent).toBe("尚未保存");
  expect(save()).toMatchObject({ targetLang: "zh-TW", sourceLang: "auto" });
});

it("selects with a click, reloads the code, and restores Simplified Chinese on reset", async () => {
  const { input, list, type, save } = await options("zh-CN");
  input.click();
  expect(list.children.length).toBeGreaterThanOrEqual(14);
  type("Japanese");
  list.children[0].click();
  const stored = save();
  expect(stored.targetLang).toBe("ja");
  const reloaded = await options(stored.targetLang);
  expect(reloaded.input.value).toBe("ja");
  expect(reloaded.field("#languageName").textContent).toBe("日语");
  reloaded.field("#restore").click();
  expect(reloaded.input.value).toBe("zh-CN");
});

it.each(["x-manga-42", "古典中文（自订）", "English"])("round trips %s unchanged after cancelling a search", async value => {
  const { input, type, key, save } = await options(value);
  expect(input.value).toBe(value);
  type("繁");
  expect(key("Escape")).toBe(true);
  expect(input.value).toBe(value);
  type("zh");
  input.dispatchEvent(new Event("blur"));
  expect(save().targetLang).toBe(value);
});

it("offers an unmatched custom code as literal text without substituting the default", async () => {
  const { type, list, key, save } = await options("fr");
  type("pt-BR");
  expect(list.children).toHaveLength(1);
  expect(list.children[0].attributes.get("role")).toBe("option");
  key("Enter");
  expect(save().targetLang).toBe("pt-BR");
});

it("falls back for invalid storage without rewriting nonempty custom strings", async () => {
  for (const bad of [null, { code: "ja" }, "  "]) {
    const { input, save } = await options(bad);
    expect(input.value).toBe(DEFAULT_SETTINGS.targetLang);
    expect(save().targetLang).toBe(DEFAULT_SETTINGS.targetLang);
  }
  const custom = "  x-custom  ";
  expect((await options(custom)).save().targetLang).toBe(custom);
});
