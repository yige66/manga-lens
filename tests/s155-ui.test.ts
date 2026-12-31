import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { applyBrand } from "../src/ui/brand.js";

const markup = (name: string) => readFileSync(new URL(`../src/${name}/${name}.html`, import.meta.url), "utf8");

it("uses scalable layouts and keeps service-specific examples out of the controls", () => {
  for (const page of ["popup", "options"]) {
    expect(markup(page)).toContain('name="viewport"');
    expect(markup(page)).not.toMatch(/deepseek|Base URL|Bridge URL|Debug API/i);
  }
  expect(markup("options")).toMatch(/整页图片.*费用/);
  expect(markup("popup")).toContain("右键");
});

afterEach(() => { vi.unstubAllGlobals(); });

it("uses the same local, scalable Manga Lens title on both surfaces with no external artwork", () => {
  const mark = { src: "" };
  vi.stubGlobal("document", { querySelector: () => mark, body: { style: { setProperty: vi.fn() } } });
  vi.stubGlobal("chrome", { runtime: { getURL: (path: string) => path } });
  applyBrand();
  expect(mark.src).toMatch(/^assets\/brand\/[\w-]+\.svg$/);
  const svg = readFileSync(new URL("../src/" + mark.src, import.meta.url), "utf8");
  expect(svg).toContain("viewBox=");
  expect(svg).not.toMatch(/<script|<image|<foreignObject|href=["']https?/i);
  for (const page of ["popup", "options"]) {
    const html = markup(page);
    expect(html).toMatch(/<h1[^>]*>[\s\S]*?alt="Manga Lens"[\s\S]*?<\/h1>/);
    expect(html).toContain('id="status" role="status"');
    expect(html).not.toMatch(/<script[^>]*src=["']https?|<link[^>]*href=["']https?/);
  }
});

it("keeps keyboard, high contrast and reduced motion accommodations on the cut-paper controls", () => {
  const css = readFileSync(new URL("../src/ui/tokens.css", import.meta.url), "utf8");
  expect(css).toContain(":focus-visible");
  const reducedMotion = css.split("@media (prefers-reduced-motion: reduce)")[1];
  // A universal selector alone loses to both the button and switch animations.
  expect(reducedMotion).toMatch(/input\[role=switch\]::before[^{}]*input\[role=switch\]::after\s*\{[^}]*transition: none/);
  // Shared button transitions and displacement are opt-in only.
  const controls = readFileSync(new URL("../src/ui/controls.css", import.meta.url), "utf8");
  const [base, motion] = controls.split("@media (prefers-reduced-motion: no-preference)");
  expect(base).not.toMatch(/transition:|animation:|translate:/);
  expect(motion).toMatch(/button\s*\{[^}]*transition:/);
  expect(css).toContain("forced-colors: active");
  expect(css).toContain("clip-path: polygon(");
  for (const page of ["popup", "options"]) {
    for (const [, id] of markup(page).matchAll(/<(?:input|select|textarea) [^>]*id="([^"]+)"/g)) {
      expect(markup(page)).toContain(`for="${id}"`);
    }
  }
});

it("shows actionable connection errors without displaying response bodies", async () => {
  const controls = new Map<string, EventTarget & { value: string; textContent: string; disabled: boolean }>();
  function control(selector: string) {
    if (!controls.has(selector)) controls.set(selector, Object.assign(new EventTarget(), {
      value: "", textContent: "", disabled: false, dataset: {}
    }));
    return controls.get(selector)!;
  }
  vi.stubGlobal("document", {
    body: { style: { setProperty: vi.fn() } },
    querySelector: control, querySelectorAll: () => [], addEventListener: vi.fn()
  });
  vi.stubGlobal("chrome", {
    runtime: { getURL: (path: string) => path },
    storage: { local: { get: async () => ({ provider: "openai" }) }, onChanged: { addListener: vi.fn() } }
  });
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  await import("../src/options/index.js");
  const button = control("#testConnection");
  async function test(message: RegExp) {
    button.dispatchEvent(new Event("click"));
    await vi.waitFor(() => expect(button.disabled).toBe(false));
    expect(control("#connection").textContent).toMatch(message);
    expect(control("#connection").textContent).not.toContain("private");
  }
  control("#openaiApiKey").value = "test";
  request.mockResolvedValueOnce(new Response("private", { status: 429 }));
  await test(/429.*重试/);
  request.mockRejectedValueOnce(new TypeError("private"));
  await test(/检查.*网络/);
  control("#provider").value = "bridge";
  request.mockResolvedValueOnce(new Response("private", { status: 404 }));
  await test(/404.*检查.*地址/);
  control("#bridgeUrl").value = "bad";
  await test(/地址.*http/);
  expect(request).toHaveBeenCalledTimes(3);
});
