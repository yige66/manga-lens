// Run after npm run build. Set CHROMIUM_PATH for a non-default Playwright Chromium.
// Uses an isolated extension profile and an intercepted reader. No external service is needed.
import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import { once } from "node:events";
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
        target: rect.width >= 44 && rect.height >= 44,
        outlined: parseFloat(style.outlineWidth) >= 2,
        still: !switchMotion && style.transitionDuration === "0s"
      };
    });
    assert.deepEqual(focus, { id, hit: id, visible: true, target: true, outlined: true, still: true }, page.url() + " #" + id);
    if (id === "enabled") await page.keyboard.press("Space");
  }
  await page.click("#restore");
  assert.match(await page.innerText("#status"), /清空密钥/);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  return ids.length;
}

/** Exercise actual focus, scrolling, validation and persistence through the built options page. */
async function checkEditors(page, worker, width) {
  await worker.evaluate(() => chrome.storage.local.set({
    targetLang: "x-custom", sourceLang: "en", glossary: [{ from: "Moon", to: "月" }]
  }));
  await page.setViewportSize({ width, height: 600 });
  await page.reload();
  await page.waitForSelector("#save:enabled");
  const input = page.getByRole("combobox", { name: "译文语言" });
  const list = page.getByRole("listbox", { name: "译文语言" });
  const focus = () => page.evaluate(() => document.activeElement.id);
  assert.equal(await input.inputValue(), "x-custom");
  await input.click();
  assert.equal(await list.getByRole("option").count(), 14);
  assert(await list.evaluate(el => {
    const r = el.getBoundingClientRect();
    return r.top >= 0 && r.bottom <= document.querySelector("footer").getBoundingClientRect().top &&
      r.left >= 0 && r.right <= innerWidth && el.scrollWidth <= el.clientWidth &&
      [...el.children].every(item => item.getBoundingClientRect().height >= 44);
  }));
  await input.press("Tab");
  assert.equal(await focus(), "addTerm", "Tab past the expanded scrollable list");
  assert(await list.isHidden());
  await page.keyboard.press("Shift+Tab");
  assert.equal(await focus(), "targetLang");
  await input.fill("繁");
  assert.equal(await list.getByRole("option").count(), 1);
  await input.press("Escape");
  assert.equal(await input.inputValue(), "x-custom");
  await input.fill("English");
  await list.getByRole("option", { name: /English/ }).click();
  assert.equal(await input.inputValue(), "en");
  await input.fill("zh");
  await input.press("ArrowDown");
  await input.press("ArrowDown");
  assert.equal(await input.getAttribute("aria-activedescendant"), await list.getByRole("option", { selected: true }).getAttribute("id"));
  await input.press("Enter");
  assert.equal(await input.inputValue(), "zh-TW");
  assert.equal(await focus(), "targetLang");
  await input.press("Tab");
  assert.equal(await focus(), "addTerm");
  assert(await page.getByRole("button", { name: "添加", exact: true }).isVisible());
  const dialog = page.getByRole("dialog", { name: "添加词条", exact: true });
  for (const action of ["Escape", "backdrop", "cancel"]) {
    await page.keyboard.press("Enter");
    await dialog.waitFor();
    assert.equal(await focus(), "termFrom");
    await page.fill("#termFrom", "Unsubmitted");
    await page.keyboard.press("Control+s");
    assert.equal((await worker.evaluate(() => chrome.storage.local.get("targetLang"))).targetLang, "x-custom");
    if (action === "backdrop") await page.mouse.click(2, 2);
    else if (action === "cancel") await dialog.getByRole("button", { name: "取消" }).click();
    else await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await focus(), "addTerm");
    assert.equal(await page.inputValue("#glossary"), "Moon=月");
  }
  await page.keyboard.press("Enter");
  await dialog.waitFor();
  assert(await dialog.evaluate(el => el.matches(":modal") && el.scrollWidth <= el.clientWidth &&
    [...el.querySelectorAll("input,button")].every(item => {
      const r = item.getBoundingClientRect();
      return r.left >= 0 && r.right <= innerWidth && r.width >= 44 && r.height >= 44;
    })));
  await page.keyboard.press("Enter");
  assert.match(await dialog.getByRole("alert").innerText(), /填写原文/);
  await page.fill("#termFrom", "moon");
  await page.keyboard.press("Tab");
  assert.equal(await focus(), "termTo");
  await page.fill("#termTo", "星");
  await page.keyboard.press("Enter");
  assert.match(await dialog.getByRole("alert").innerText(), /已存在/);
  assert.equal(await focus(), "termFrom");
  await page.fill("#termFrom", "Star");
  await page.keyboard.press("Enter");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await focus(), "addTerm");
  assert.equal(await page.innerText("#termCount"), "2 组");
  assert.match(await page.innerText("#status"), /已添加/);
  await page.keyboard.press("Control+s");
  await page.waitForFunction(() => document.querySelector("#status").textContent === "已保存");
  const stored = await worker.evaluate(() => chrome.storage.local.get(["sourceLang", "targetLang", "glossary"]));
  assert.deepEqual(stored, {
    sourceLang: "auto", targetLang: "zh-TW", glossary: [{ from: "Moon", to: "月" }, { from: "Star", to: "星" }]
  });
  await page.reload();
  await page.waitForSelector("#save:enabled");
  assert.equal(await input.inputValue(), "zh-TW");
  assert.equal(await page.inputValue("#glossary"), "Moon=月\nStar=星");
}

/** Use real rasterized text and the packaged recognizer, including recycled
 * readers where a previously translatable page becomes empty. */
async function checkImageFeedback(worker) {
  await worker.evaluate(() => chrome.storage.local.set({
    enabled: true, autoTranslate: false, pageVisionFallback: false, debug: true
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
    return route.fulfill({ contentType: "text/html", body: `<!doctype html><body style="margin:0;--target:5px"><img src="${path}.png">
      <script>window.showText = text => {
        const canvas = document.createElement("canvas");
        canvas.width = 360; canvas.height = 600;
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, 360, 600);
        ctx.fillStyle = "#111"; ctx.font = "bold 32px Arial"; ctx.fillText(text, 25, 150);
        document.images[0].src = canvas.toDataURL();
      };</script>` });
  });
  const button = reader.locator(".translate-button");
  await reader.goto("http://127.0.0.1/paper");
  for (const kind of ["bridge", "openai"]) {
    await worker.evaluate(provider => chrome.storage.local.set({ provider }), kind);
    await reader.reload();
    await reader.waitForSelector('img[data-ml-recognized="0"]');
    assert.equal(await button.count(), 0);
    await reader.evaluate(() => window.showText("QZXVJQ ||| ???"));
    await reader.waitForFunction(() => document.images[0].currentSrc.startsWith("data:") &&
      !document.images[0].hasAttribute("data-ml-recognized"));
    await reader.waitForSelector('img[data-ml-recognized="0"]', { timeout: 30000 });
    assert.equal(await button.count(), 0);
    await reader.evaluate(() => window.showText("WAIT FOR ME!"));
    await button.waitFor({ timeout: 20000 });
    await reader.screenshot({ path: resolve(run, `${kind}-button.png`) });
    await reader.evaluate(() => { document.body.style.height = "1600px"; window.scrollTo(0,800); });
    await button.waitFor({ state: "hidden" });
    await reader.evaluate(() => { window.scrollTo(0,0); document.body.style.height = ""; });
    await button.waitFor();
    if (kind === "bridge") {
      await reader.evaluate(() => { document.images[0].src = "/blank.png"; });
      await reader.waitForSelector('img[data-ml-recognized="0"]');
      assert.equal(await button.count(), 0);
    }
  }
  await reader.emulateMedia({ reducedMotion: "reduce", forcedColors: "active" });
  assert(await button.evaluate(el => el.getRootNode() instanceof ShadowRoot && el.offsetHeight >= 44 &&
    el.offsetWidth >= 44 && getComputedStyle(el).transitionDuration === "0s"));
  const card = reader.locator(".ml-text-translation");
  const send = (state, translation) => worker.evaluate(async message => {
    const [tab] = await chrome.tabs.query({ url: "http://127.0.0.1/paper" });
    await chrome.tabs.sendMessage(tab.id, { type: "ML_SHOW_TEXT_TRANSLATION", text: "Hi", requestId: "qa", ...message });
  }, { state, translation });
  await send("loading", "正在翻译…");
  assert.equal(await card.getAttribute("aria-busy"), "true");
  await send("success", "<b>text</b>".repeat(300));
  assert(await card.evaluate(el => {
    const r = el.getBoundingClientRect(), body = el.querySelector(".ml-text-body");
    return !body.querySelector("b") && body.scrollHeight > body.clientHeight &&
      r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight;
  }));
  assert(await button.isHidden());
  // Chromium puts the overflow region in the tab order when the text can scroll.
  await reader.keyboard.press("Tab");
  assert(await reader.locator(".ml-text-body").evaluate(el => el.matches(":focus-visible")));
  await reader.keyboard.press("PageDown");
  await reader.waitForFunction(() => document.querySelector("#manga-lens-host").shadowRoot.querySelector(".ml-text-body").scrollTop > 0);
  await reader.keyboard.press("Tab");
  const close = reader.getByRole("button", { name: "关闭译文" });
  assert(await close.evaluate(el => el.matches(":focus-visible") && el.offsetWidth >= 44 && el.offsetHeight >= 44));
  await reader.keyboard.press("Escape");
  assert(await card.isHidden() && await button.isVisible());
  await send("loading", "正在翻译…");
  await send("error", "翻译失败：请求超时");
  assert.equal(await card.getAttribute("data-state"), "error");
  await reader.mouse.click(8, 400);
  assert(await card.isHidden() && await button.isVisible());
  await reader.emulateMedia({ forcedColors: "none" });
  await reader.goto("http://127.0.0.1/blank");
  await reader.waitForSelector('img[data-ml-recognized="0"]');
  assert.equal(await button.count(), 0);
  await reader.close();
}

/** Run both real adapters against an isolated HTTP fixture. Deliberately
 * omit the second balloon, then exercise both repair and terminal failure. */
async function checkRepairs(worker) {
  let mode = "blank";
  const calls = [];
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") { res.writeHead(405); res.end(); return; }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const compatible = req.url === "/chat/completions";
    const args = compatible ? JSON.parse(body.messages[1].content[0].text) : body;
    const blocks = args.blocks;
    calls.push({ kind: compatible ? "openai" : "bridge", ids: blocks?.map(b => b.id), context: args.pageContext });
    const reply = blocks ? { entries: mode === "repair" ? [{ id: blocks[0].id, src: "RUN AWAY!", zh: "快逃！" }] : [] }
      : { lines: [{ kind: "dialogue", en: "WAIT FOR ME!", zh: "等等我！", box: [55, 170, 520, 60] }] };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(compatible ? { choices: [{ message: { content: JSON.stringify(reply) } }] } : reply));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const kind of ["bridge", "openai"]) {
      await worker.evaluate(({kind,baseUrl}) => chrome.storage.local.set({
        enabled: true, autoTranslate: true, debug: true, pageVisionFallback: true, targetLang: "zh-CN",
        provider: kind, openaiBaseUrl: baseUrl, bridgeUrl: baseUrl, openaiApiKey: "local-test-only",
        providerConfig: { kind, id: kind, baseUrl, model: "local-test", batchSize: 1, concurrency: 1,
          enabled: true, timeoutMs: 5000, maxTextLength: 12000 }
      }), {kind,baseUrl});
      for (mode of ["blank", "garbage", "repair", "fail"]) {
        calls.length = 0;
        const reader = await context.newPage();
        await reader.setViewportSize({ width: 480, height: 640 });
        await reader.route("http://127.0.0.1/**", route => route.fulfill({ contentType: "text/html", body: `<!doctype html>
          <body style="margin:0"><img><script>
            const canvas=document.createElement("canvas");canvas.width=480;canvas.height=600;
            const c=canvas.getContext("2d");c.fillStyle="white";c.fillRect(0,0,480,600);
            c.fillStyle="#111";c.font="bold 32px Arial";
            const mode=${JSON.stringify(mode)};
            if(mode==="garbage") c.fillText("QZXVJQ ||| ???",25,130);
            if(mode==="repair"||mode==="fail"){
              c.fillText("WAIT FOR ME!",25,130);
              c.fillText("RUN AWAY!",mode==="repair"?210:195,440);
            }
            document.images[0].src=canvas.toDataURL();
          </script>` }));
        try {
          await reader.goto(`http://127.0.0.1/${kind}/${mode}`);
          await reader.waitForSelector("img[data-ml-recognized]", { timeout: 30000 });
          if (mode === "blank" || mode === "garbage") {
            assert.equal(await reader.locator("img").getAttribute("data-ml-recognized"), "0");
            assert.equal(await reader.locator(".translate-button").count(), 0);
            assert.equal(calls.length, 0);
            continue;
          }
          await reader.waitForFunction(() => ["ready","failed"].includes(window.__mangaLens?.metrics().pages[0]?.phase),
            undefined, { timeout: 30000 });
          const state = await reader.evaluate(() => window.__mangaLens.metrics().pages[0]);
          const report = JSON.parse(await reader.locator("img").getAttribute("data-ml-coverage"));
          assert.equal(state.phase, mode === "repair" ? "ready" : "failed", JSON.stringify({calls, errors: state.errors}));
          assert.equal(calls[0].ids, undefined);
          assert(calls.length >= 2 && calls.every(c => c.kind === kind));
          assert(calls.slice(1).every(c => c.ids?.length === 1 && c.ids[0] === calls[1].ids[0]),
            JSON.stringify({ kind, mode, calls, phase: state.phase, errors: state.errors }));
          assert.match(calls[1].context, /WAIT FOR ME/i);
          if (mode === "repair") {
            assert.equal(report.recognized, 2);
            assert.equal(report.paired, 2);
            assert.deepEqual(report.missing, []);
            assert.deepEqual(state.entries.map(e => e.translatedText).sort(), ["等等我！", "快逃！"].sort());
          } else {
            assert(report.missing.length > 0);
            assert.equal(await reader.locator("canvas.manga-layer:visible").count(), 0);
          }
        } finally { await reader.close(); }
      }
    }
  } finally { server.close(); }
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
      assert.match(hint, kind === "openai" ? /整页图片.*费用/ : /本地服务.*整页图片.*额度/);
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
  await checkEditors(page, worker, 360);
  await page.emulateMedia({ forcedColors: "none", reducedMotion: "reduce" });
  await checkEditors(page, worker, 1280);
  await checkImageFeedback(worker);
  await checkRepairs(worker);
  assert.deepEqual(errors, []);
  console.log(sizes.length * 2, "layouts,", stops, "Tab stops, languages, glossary dialog, shortcut, error, motion, contrast, selection and image feedback verified.", run);
} finally {
  await context.close();
}
