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

it("uses paper and ink tracks without vermilion on switches", () => {
  const css = source("ui/tokens.css");
  expect(css).toContain("--switch-off: #D9D2C4;");
  expect(css).toContain("--switch-on: var(--ink);");
  expect(css).toMatch(/input\[role=switch\]\s*\{[^}]*background: var\(--switch-off\)/);
  expect(css).toMatch(/input\[role=switch\]:checked\s*\{[^}]*background: var\(--switch-on\)/);
  expect(css).not.toMatch(/input\[role=switch\][^{]*\{[^}]*(?:vermilion|#B23A2E)/i);
});

it("stacks options fields and evenly shares footer space at 720px", () => {
  const mobile = source("ui/tokens.css").split("@media (max-width: 720px)")[1]?.split("@media")[0];
  expect(mobile).toMatch(/\.fields\s*\{[^}]*grid-template-columns: minmax\(0, 1fr\)/);
  expect(mobile).toMatch(/footer button\s*\{[^}]*flex: 1;/);
});

it("darkens the primary button to black on hover", () => {
  expect(source("ui/tokens.css")).toMatch(/\.primary:hover\s*\{[^}]*background: #000;/);
});

it("defines the five ink-line palette tokens", () => {
  const css = source("ui/tokens.css");
  for (const [name, color] of Object.entries({ paper: "#F7F3EA", ink: "#121212", secondary: "#4A4A4A", vermilion: "#B23A2E", stroke: "#121212" })) {
    expect(css).toContain(`--${name}: ${color};`);
  }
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
