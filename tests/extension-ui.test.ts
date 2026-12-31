import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";

const source = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");

it("labels the popup action as entering the details page", () => {
  const html = source("popup/popup.html");
  expect(html).toMatch(/<button [^>]*id="openSettings"[^>]*>进入详情页<\/button>/);
  expect(html).not.toContain("打开设置");
});

it("opens a new options tab only on click, then closes the popup", async () => {
  const button = new EventTarget();
  const create = vi.fn().mockResolvedValue({});
  const close = vi.fn();
  vi.stubGlobal("window", { close });
  vi.stubGlobal("document", {
    body: { style: { setProperty: vi.fn() } },
    querySelector: (selector: string) => selector === "#openSettings" ? button : new EventTarget(),
  });
  vi.stubGlobal("chrome", {
    runtime: { getURL: (path: string) => `chrome-extension://test/${path}` },
    tabs: { create },
    storage: { local: { get: async () => ({}) } },
  });
  try {
    await import("../src/popup/index.js");
    expect(create).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    button.dispatchEvent(new Event("click"));
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith({ url: "chrome-extension://test/options.html" });
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect(create.mock.invocationCallOrder[0]).toBeLessThan(close.mock.invocationCallOrder[0]!);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("uses popup.html for the toolbar action", () => {
  const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
  expect(manifest.action.default_popup).toBe("popup.html");
});

it("uses monochrome tracks on full-height switch targets", () => {
  const css = source("ui/tokens.css");
  expect(css).toContain("--switch-off: var(--muted);");
  expect(css).toContain("--switch-on: var(--ink);");
  expect(css).toMatch(/input\[role=switch\]\s*\{[^}]*height: var\(--target\)/);
  expect(css).toMatch(/input\[role=switch\]:checked\s*\{[^}]*var\(--switch-on\)/);
  expect(css).not.toMatch(/input\[role=switch\][^{]*\{[^}]*(?:vermilion|#B23A2E)/i);
});

it("stacks options fields and evenly shares footer space at 720px", () => {
  const mobile = source("ui/tokens.css").split("@media (max-width: 720px)")[1]?.split("@media")[0];
  expect(mobile).toMatch(/\.fields\s*\{[^}]*grid-template-columns: minmax\(0, 1fr\)/);
  expect(mobile).toMatch(/footer button\s*\{[^}]*flex: 1;/);
});

it("shares enabled hover, pressed, disabled and keyboard states between both documents", () => {
  for (const name of ["options", "popup"]) expect(source(`${name}/${name}.html`)).toContain('href="tokens.css"');
  expect(source("ui/tokens.css")).toContain('@import "./controls.css"');
  const css = source("ui/controls.css");
  expect(css).toMatch(/button:enabled:hover[^{]*\{[^}]*background: var\(--ink\)/);
  expect(css).toMatch(/button:enabled:active[^{]*\{[^}]*box-shadow: none/);
  expect(css).toContain("button:disabled");
  expect(css).toContain(":focus-visible");
  expect(css).toContain("forced-colors: active");
});

it("styles the glossary dialog, language list and form feedback with the same tokens", () => {
  const css = source("ui/tokens.css");
  for (const selector of ["#termDialog", "#languageList", "#termError", "[role=option]"]) {
    expect(css).toContain(selector);
  }
  expect(css).toContain("var(--frame)");
  expect(css).toContain("var(--panel-shadow)");
  expect(css).not.toMatch(/#F7F3EA|#B23A2E|#D9D2C4|#135537/i);
});

it("uses one bundled UI font in both extension pages and the shadow controls", () => {
  const face = '"Manga Lens Noto Sans SC"';
  expect(source("ui/controls.css")).toContain("--ui-font: " + face);
  for (const path of ["ui/tokens.css", "content/content.css"]) {
    expect(source(path)).toContain("font-family: " + face);
    expect(source(path)).toContain("noto-sans-sc-chinese-simplified-400.woff2");
  }
  expect(source("ui/tokens.css")).toMatch(/body\s*\{[^}]*var\(--ui-font\)/);
  expect(source("content/overlay.css")).toMatch(/\.ml-text-translation[^{}]*\{[^}]*var\(--ui-font\)/);
});

it("renders the options brand mark and save action with labelled controls", () => {
  const html = source("options/options.html");
  expect(html).toMatch(/<img [^>]*logo-mark/);
  expect(html).toMatch(/<button [^>]*id="save"[^>]*>保存<\/button>/);
  for (const [, id] of html.matchAll(/<(?:input|select|textarea) [^>]*id="([^"]+)"/g)) {
    expect(html).toContain(`for="${id}"`);
  }
});

it("renders a labelled auto-translate switch in the popup", () => {
  const html = source("popup/popup.html");
  expect(html).toMatch(/<input (?=[^>]*id="autoTranslate")(?=[^>]*type="checkbox")[^>]*role="switch"/);
  expect(html).toContain('for="autoTranslate">自动翻译</label>');
});
