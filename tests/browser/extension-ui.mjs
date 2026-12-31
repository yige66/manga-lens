// Run after npm run build. Set CHROMIUM_PATH for a non-default Playwright Chromium.
// Uses an isolated extension profile and an intercepted reader. No external service is needed.
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync } from "node:fs";
import { resolve } from "node:path";
import { chromium } from "playwright-core";
import { PNG } from "pngjs";

const dist = resolve("dist");
mkdirSync("tmp", { recursive: true });
const run = mkdtempSync(resolve("tmp/manga-lens-ui-"));
const context = await chromium.launchPersistentContext(resolve(run, "profile"), {
  executablePath: process.env.CHROMIUM_PATH || chromium.executablePath(),
  headless: true,
  args: ["--disable-blink-features=AutomationControlled", "--disable-extensions-except=" + dist, "--load-extension=" + dist]
});
const errors = [];
context.setDefaultTimeout(10000);
context.on("page", page => page.on("pageerror", error => errors.push(error.message)));

/** Inspect actual Tab order and hit testing, including the sticky save bar after an edit. */
async function checkKeyboard(page) {
  const ids = await page.evaluate(() => [...document.querySelectorAll("button,input,select,textarea")]
    .filter(el => el.getBoundingClientRect().width && !el.disabled).map(el => el.id));
  assert(ids.includes("save") && ids.includes("glossary") && ids.includes("testConnection"));
  for (const id of ids) {
    await page.keyboard.press("Tab");
    const focus = await page.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(resolve));
      const el = document.activeElement;
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const bottom = el.closest("footer") ? innerHeight : document.querySelector("footer").getBoundingClientRect().top;
      const switchMotion = el.matches("input[role=switch]") && getComputedStyle(el, "::before").transitionDuration !== "0s";
      return {
        id: el.id, hit: document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)?.id,
        visible: rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= bottom + 1,
        outlined: parseFloat(style.outlineWidth) >= 2,
        still: !switchMotion && style.transitionDuration === "0s"
      };
    });
    assert.deepEqual(focus, { id, hit: id, visible: true, outlined: true, still: true }, page.url() + " #" + id);
    if (id === "enabled") await page.keyboard.press("Space");
  }
  await page.click("#restore");
  assert.match(await page.innerText("#status"), /清空密钥/);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  return ids.length;
}

/** A text-free scan completes with zero coverage. A blank image that could
 * still be loading fails before detection and must remain retryable. */
async function checkImageFeedback(worker) {
  await worker.evaluate(() => chrome.storage.local.set({
    enabled: true, autoTranslate: false, pageVisionFallback: false
  }));
  const reader = await context.newPage();
  await reader.setViewportSize({ width: 360, height: 600 });
  await reader.route("http://127.0.0.1/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/paper.png" || path === "/blank.png") {
      const page = new PNG({ width: 360, height: 600 });
      page.data.fill(path === "/paper.png" ? 235 : 255);
      for (let i = 3; i < page.data.length; i += 4) page.data[i] = 255;
      return route.fulfill({ contentType: "image/png", body: PNG.sync.write(page) });
    }
    if (path !== "/paper" && path !== "/blank") return route.fulfill({ status: 404 });
    return route.fulfill({ contentType: "text/html", body: `<!doctype html><body style="margin:0"><img src="${path}.png"></body>` });
  });
  const button = reader.locator(".translate-button");
  await reader.goto("http://127.0.0.1/paper");
  await button.click();
  await reader.waitForFunction(() => document.images[0].dataset.mlCoverage);
  assert.equal(await reader.evaluate(() => JSON.parse(document.images[0].dataset.mlCoverage).translated), 0);
  assert.equal(await button.innerText(), "无译文");
  assert(await button.isDisabled());
  assert.match(await button.getAttribute("aria-label"), /保留原图/);
  await reader.goto("http://127.0.0.1/blank");
  await button.click();
  await reader.getByRole("button", { name: /翻译失败/ }).waitFor();
  assert.equal(await button.innerText(), "重试");
  assert(await button.isEnabled());
  await reader.close();
}

try {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  const base = "chrome-extension://" + new URL(worker.url()).host;
  const model = "model-" + "wide".repeat(48);
  await worker.evaluate(openaiModel => chrome.storage.local.set({ provider: "openai", enabled: true, openaiModel }), model);
  const popup = await context.newPage();
  await popup.setViewportSize({ width: 360, height: 600 });
  await popup.goto(base + "/popup.html");
  await popup.waitForSelector("#enabled:enabled");
  assert.equal(await popup.innerText("#model"), model);
  assert.equal(await popup.getAttribute("#model", "title"), model);
  assert(await popup.locator("#model").evaluate(el => el.scrollWidth <= el.clientWidth && document.body.scrollWidth <= innerWidth));
  assert(await popup.locator("#model").evaluate(el => {
    if (el.clientHeight > 3 * parseFloat(getComputedStyle(el).lineHeight)) return false;
    el.scrollTop = el.scrollHeight;
    const accessible = el.scrollTop > 0 && el.innerText.endsWith("wide");
    el.scrollTop = 0;
    return accessible;
  }));
  await popup.keyboard.press("Tab");
  assert.equal(await popup.evaluate(() => document.activeElement.id), "enabled");
  await popup.keyboard.press("Space");
  await popup.waitForSelector("#enabled:enabled:not(:checked)");
  assert(await popup.isDisabled("#autoTranslate") && await popup.isDisabled("#openSettings"));
  assert.match(await popup.innerText("#enabledHelp"), /开启.*设置/);
  assert.equal(await popup.evaluate(() => document.activeElement.id), "enabled");
  await popup.locator("body").screenshot({ path: resolve(run, "disabled.png"), animations: "disabled" });
  await popup.keyboard.press("Space");
  await popup.waitForSelector("#openSettings:enabled");
  assert(!/开启.*设置/.test(await popup.innerText("#enabledHelp")));
  await popup.keyboard.press("Tab");
  await popup.keyboard.press("Space");
  await popup.waitForSelector("#autoTranslate:enabled:not(:checked)");
  assert.equal(await popup.evaluate(() => document.activeElement.id), "autoTranslate");
  // The toolbar keeps its natural size. In a tab, use the extra space without stretching controls.
  for (const width of [352, 360, 901, 1280]) {
    await popup.setViewportSize({ width, height: 720 });
    const panel = await popup.locator("body").boundingBox();
    assert.equal(panel.width, 352);
    assert(panel.x >= 0 && panel.x + panel.width <= width && panel.y + panel.height <= 720);
    if (width <= 360) assert.equal(panel.x, (width - panel.width) / 2);
    else assert(panel.x >= width / 2);
    assert(await popup.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }

  const page = await context.newPage();
  await page.emulateMedia({ reducedMotion: "reduce" });
  const sizes = [[360, 600], [390, 780], [720, 540], [721, 540], [900, 600], [901, 600], [1280, 720]];
  let stops = 0;
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    for (const kind of ["bridge", "openai"]) {
      await worker.evaluate(provider => chrome.storage.local.set({ provider }), kind);
      await page.goto(base + "/options.html?width=" + width + "&kind=" + kind);
      await page.waitForSelector("#save:enabled");
      await page.evaluate(() => document.fonts.ready);
      assert.equal(await page.inputValue("#provider"), kind);
      const hint = await page.innerText("label[for=pageVisionFallback]");
      assert.match(hint, kind === "openai" ? /整页图片.*费用/ : /仅.*OpenAI.*生效/);
      if (kind === "bridge") assert(!hint.includes("发送"));
      stops += await checkKeyboard(page);
    }
  }

  await page.setViewportSize({ width: 360, height: 600 });
  await page.fill("#glossary", Array.from({ length: 40 }, (_, i) => "name" + i + "=词").join("\n") + "\nmissing");
  await page.locator("#glossary").evaluate(el => { el.scrollTop = 0; });
  await page.click("#locateTerm");
  await page.waitForFunction(() => {
    const el = document.querySelector("#glossary");
    return el.scrollTop + el.clientHeight >= el.scrollHeight - 3;
  }, null, { timeout: 1500 });
  await page.fill("#glossary", "A=甲\nB=乙\na=重复\n格式错误");
  await page.click("#locateTerm");
  assert.equal(await page.locator("#glossary").evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)), "a=重复");
  await page.keyboard.press("Control+s");
  await page.waitForFunction(() => document.querySelector("#status").textContent.includes("跳过 2 行"));
  assert.equal(await page.evaluate(() => document.activeElement.id), "glossary");
  assert.equal(await page.locator("#status").evaluate(el => getComputedStyle(el).animationName), "none");
  await page.screenshot({ path: resolve(run, "terms.png") });
  await page.reload();
  await page.waitForSelector("#save:enabled");
  assert.equal(await page.inputValue("#glossary"), "A=甲\nB=乙");

  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.click("#save");
  await page.waitForSelector('#status[data-state="success"]');
  const stamp = await page.locator("#status").evaluate(el => getComputedStyle(el).animationName);
  assert.equal(stamp, "stamp");
  await page.waitForFunction(() => document.querySelector("#status").getAnimations().length === 0);

  await page.fill("#bridgeUrl", "invalid");
  await page.click("#testConnection");
  assert.match(await page.innerText("#connection"), /地址.*https/);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.screenshot({ path: resolve(run, "error.png") });
  await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" });
  assert(await page.locator("#enabled").evaluate(el =>
    matchMedia("(forced-colors: active)").matches && getComputedStyle(el).appearance === "auto"));
  await page.screenshot({ path: resolve(run, "contrast.png") });
  await checkImageFeedback(worker);
  assert.deepEqual(errors, []);
  console.log(sizes.length * 2, "layouts,", stops, "Tab stops, glossary, shortcut, error, motion, contrast and image feedback verified.", run);
} finally {
  await context.close();
}
