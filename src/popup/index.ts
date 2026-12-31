import { DEFAULT_SETTINGS, normalizeOpenAIModel } from "../shared/contracts.js";
import { applyBrand } from "../ui/brand.js";
import { rememberFocus } from "../ui/focus.js";
import { normalizeEnabled } from "../shared/validation.js";
import { showStatus } from "../ui/status.js";

applyBrand();
const toggle = document.querySelector<HTMLInputElement>("#autoTranslate")!;
const master = document.querySelector<HTMLInputElement>("#enabled")!;
const openSettings = document.querySelector<HTMLButtonElement>("#openSettings")!;

function setEnabled(value: unknown): void {
  master.checked = normalizeEnabled(value);
  toggle.disabled = openSettings.disabled = !master.checked;
}

async function load(): Promise<void> {
  const stored = await chrome.storage.local.get(["enabled", "provider", "providerConfig", "openaiModel", "autoTranslate"]);
  const config = stored.providerConfig;
  const openai = (stored.provider ?? config?.kind ?? DEFAULT_SETTINGS.provider) === "openai";
  document.querySelector("#provider")!.textContent = openai ? "OpenAI 兼容" : "本地服务";
  const model = document.querySelector<HTMLElement>("#model")!;
  model.textContent = openai ? normalizeOpenAIModel(config?.model ?? stored.openaiModel) : "由本地服务选择";
  model.title = model.textContent;
  toggle.checked = stored.autoTranslate ?? DEFAULT_SETTINGS.autoTranslate;
  setEnabled(stored.enabled);
  master.disabled = false;
}

chrome.storage.onChanged?.addListener((changes, area) => {
  if (area === "local" && changes.enabled) setEnabled(changes.enabled.newValue);
});
master.addEventListener("change", async () => {
  const restoreFocus = rememberFocus();
  master.disabled = true;
  setEnabled(master.checked);
  showStatus("");
  try {
    await chrome.storage.local.set({ enabled: master.checked });
  } catch {
    setEnabled(!master.checked);
    showStatus("保存失败，请重试", "error");
  } finally {
    master.disabled = false;
    restoreFocus();
  }
});

void load().catch(() => { showStatus("读取失败，请重新打开弹窗", "error"); });
toggle.addEventListener("change", async () => {
  const restoreFocus = rememberFocus();
  toggle.disabled = true;
  showStatus("");
  try {
    await chrome.storage.local.set({ autoTranslate: toggle.checked });
  } catch {
    toggle.checked = !toggle.checked;
    showStatus("保存失败，请重试", "error");
  } finally {
    toggle.disabled = !master.checked;
    restoreFocus();
  }
});

openSettings.addEventListener("click", async () => {
  try {
    await chrome.tabs.create({ url: chrome.runtime.getURL("options.html") });
    window.close();
  } catch {
    showStatus("打开详情页失败，请重试", "error");
  }
});
