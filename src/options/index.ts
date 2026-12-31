import { DEFAULT_SETTINGS, normalizeOpenAIModel, type ProviderConfig, type ProviderKind } from "../shared/contracts.js";
import { DEFAULT_HTTP_BATCH_TIMEOUT_MS, providerTranslationBudgetMs } from "../shared/provider-timeouts.js";
import { inspectGlossary, serializeGlossary } from "./glossary.js";
import { installLanguagePicker } from "./language-picker.js";
import { installTermDialog } from "./term-dialog.js";
import { applyBrand } from "../ui/brand.js";
import { rememberFocus } from "../ui/focus.js";
import { normalizeEnabled, normalizeTargetLang } from "../shared/validation.js";
import { showStatus } from "../ui/status.js";

const provider = document.querySelector<HTMLSelectElement>("#provider");
const bridgeUrl = document.querySelector<HTMLInputElement>("#bridgeUrl");
const openaiBaseUrl = document.querySelector<HTMLInputElement>("#openaiBaseUrl");
const openaiModel = document.querySelector<HTMLInputElement>("#openaiModel");
const batchTimeoutRow = document.querySelector<HTMLElement>("#batchTimeoutRow");
const batchTimeoutMs = document.querySelector<HTMLInputElement>("#batchTimeoutMs");
const translateBudgetRow = document.querySelector<HTMLElement>("#translateBudgetRow");
const translateBudgetMs = document.querySelector<HTMLInputElement>("#translateBudgetMs");
const openaiApiKey = document.querySelector<HTMLInputElement>("#openaiApiKey");
const targetLang = document.querySelector<HTMLInputElement>("#targetLang")!;
const languagePicker = installLanguagePicker(targetLang, markUnsaved);
const glossary = document.querySelector<HTMLTextAreaElement>("#glossary")!;
const termCount = document.querySelector<HTMLElement>("#termCount")!;
const termHint = document.querySelector<HTMLElement>("#termHint")!;
const locateTerm = document.querySelector<HTMLButtonElement>("#locateTerm")!;
const termDialog = installTermDialog(glossary, () => {
  updateTerms();
  message(connection, "");
  showStatus("已添加 1 组，保存后生效", "success");
});
const debug = document.querySelector<HTMLInputElement>("#debug");
const autoTranslate = document.querySelector<HTMLInputElement>("#autoTranslate");
const pageVisionFallback = document.querySelector<HTMLInputElement>("#pageVisionFallback")!;
const connection = document.querySelector<HTMLParagraphElement>("#connection")!;
const saveButton = document.querySelector<HTMLButtonElement>("#save")!;
const testButton = document.querySelector<HTMLButtonElement>("#testConnection")!;
const restore = document.querySelector<HTMLButtonElement>("#restore")!;
let resetKey = false;
let autoEdited = false;
const master = document.querySelector<HTMLInputElement>("#enabled")!;
let enabledEdited = false;
master.addEventListener("change", () => { enabledEdited = true; });

applyBrand();
void load().catch(() => { showStatus("读取设置失败，请重新打开设置", "error"); });
provider?.addEventListener("change", updateProviderFields);
autoTranslate!.addEventListener("change", () => { autoEdited = true; });
// A popup change must survive an unrelated save in an already-open options tab.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.enabled && !enabledEdited) master.checked = normalizeEnabled(changes.enabled.newValue);
  if (area === "local" && changes.autoTranslate && !autoEdited) {
    autoTranslate!.checked = changes.autoTranslate.newValue ?? DEFAULT_SETTINGS.autoTranslate;
  }
});
document.addEventListener("input", event => {
  if (!termDialog.open && event.target !== targetLang) markUnsaved();
});
function markUnsaved(): void {
  showStatus("尚未保存");
  message(connection, "");
}
glossary.addEventListener("input", updateTerms);
locateTerm.addEventListener("click", () => {
  const { firstIssue } = inspectGlossary(glossary.value);
  if (!firstIssue) return;
  glossary.focus();
  glossary.setSelectionRange(firstIssue.start, firstIssue.end);
});
// Reuse the button's pending state and save path for keyboard users.
document.addEventListener("keydown", event => {
  if (event.defaultPrevented || event.isComposing || event.shiftKey || event.altKey ||
    !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "s") return;
  event.preventDefault();
  if (!termDialog.open && !event.repeat && !saveButton.disabled) saveButton.click();
});
restore.addEventListener("click", () => {
  populate(DEFAULT_SETTINGS);
  enabledEdited = true;
  resetKey = true;
  autoEdited = true;
  message(connection, "");
  showStatus("保存后将恢复默认并清空密钥");
});
saveButton.addEventListener("click", async () => {
  const restoreFocus = rememberFocus();
  saveButton.disabled = restore.disabled = true;
  setEditing(false);
  showStatus("保存中…");
  try {
    const skipped = await save();
    resetKey = false;
    autoEdited = false;
    enabledEdited = false;
    if (openaiApiKey!.value) openaiApiKey!.placeholder = "已保存，留空不变";
    openaiApiKey!.value = "";
    showStatus(skipped ? `已保存，词表跳过 ${skipped} 行` : "已保存", "success");
  } catch {
    showStatus("保存失败，请重试", "error");
  } finally {
    setEditing(true);
    saveButton.disabled = restore.disabled = false;
    restoreFocus();
  }
});
testButton.addEventListener("click", () => { void testConnection(); });

function message(element: HTMLElement, text: string, state = ""): void {
  element.dataset.state = state;
  element.textContent = text;
}

async function load(): Promise<void> {
  setEditing(false);
  restore.disabled = true;
  const stored = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS).concat("openaiApiKey"));
  populate(stored);
  setEditing(true);
  saveButton.disabled = restore.disabled = false;
}

function setEditing(enabled: boolean): void {
  for (const section of document.querySelectorAll("section")) section.inert = !enabled;
}

function populate(stored: Partial<typeof DEFAULT_SETTINGS>): void {
  master.checked = normalizeEnabled(stored.enabled);
  const storedProvider = stored.providerConfig as Partial<ProviderConfig> | undefined;
  const api = storedProvider?.kind === "openai" ? storedProvider : undefined;
  provider!.value = stored.provider ?? storedProvider?.kind ?? DEFAULT_SETTINGS.provider;
  bridgeUrl!.value = (storedProvider?.kind === "bridge" ? storedProvider.baseUrl : undefined) ?? stored.bridgeUrl ?? DEFAULT_SETTINGS.bridgeUrl;
  openaiBaseUrl!.value = api?.baseUrl ?? api?.endpoint ?? stored.openaiBaseUrl ?? DEFAULT_SETTINGS.openaiBaseUrl;
  openaiModel!.value = normalizeOpenAIModel(api?.model ?? stored.openaiModel);
  openaiApiKey!.value = "";
  openaiApiKey!.placeholder = stored.openaiApiKey ? "已保存，留空不变" : "输入服务密钥";
  batchTimeoutMs!.value = String(storedProvider?.kind === "openai" && Number.isFinite(storedProvider.batchTimeoutMs)
    ? storedProvider.batchTimeoutMs
    : DEFAULT_HTTP_BATCH_TIMEOUT_MS);
  translateBudgetMs!.value = String(providerTranslationBudgetMs({ kind: "openai", translateBudgetMs: storedProvider?.kind === "openai" ? storedProvider.translateBudgetMs : undefined }));
  languagePicker.setValue(normalizeTargetLang(stored.targetLang));
  const storedGlossary = Array.isArray(stored.glossary) ? stored.glossary.filter((entry): entry is { from: string; to: string } => Boolean(entry) && typeof entry.from === "string" && typeof entry.to === "string") : DEFAULT_SETTINGS.glossary;
  glossary.value = serializeGlossary(storedGlossary);
  updateTerms();
  debug!.checked = stored.debug === true;
  autoTranslate!.checked = stored.autoTranslate !== false;
  pageVisionFallback.checked = stored.pageVisionFallback ?? DEFAULT_SETTINGS.pageVisionFallback;
  updateProviderFields();
}

/** Point to one fix at a time without blocking saves or echoing the user's text into the alert. */
function updateTerms(): void {
  const { entries, firstIssue } = inspectGlossary(glossary.value);
  termCount.textContent = `${entries.length} 组`;
  locateTerm.hidden = !firstIssue;
  const hint = !firstIssue ? "" : firstIssue.duplicateOf
    ? `第 ${firstIssue.line} 行重复，沿用第 ${firstIssue.duplicateOf} 行`
    : `第 ${firstIssue.line} 行请用“原文=译文”`;
  if (termHint.textContent !== hint) termHint.textContent = hint;
}

async function save(): Promise<number> {
  const { entries, skipped } = inspectGlossary(glossary.value);
  const selected = (provider?.value === "openai" ? "openai" : "bridge") as ProviderKind;
  const providerConfig: ProviderConfig = selected === "bridge" ? {
    kind: "bridge", id: "bridge", baseUrl: bridgeUrl?.value.trim() || DEFAULT_SETTINGS.bridgeUrl, batchSize: 1, concurrency: 1, batchConcurrency: 1, maxTextLength: 12_000, timeoutMs: 180_000, batchTimeoutMs: 60_000, translateBudgetMs: providerTranslationBudgetMs({ kind: "bridge" }), enabled: true
  } : {
    kind: "openai", id: "openai", baseUrl: openaiBaseUrl?.value.trim() || DEFAULT_SETTINGS.openaiBaseUrl, model: normalizeOpenAIModel(openaiModel?.value), batchSize: 1, concurrency: 3, batchConcurrency: 3, maxTextLength: 12_000, timeoutMs: 180_000, batchTimeoutMs: parseBatchTimeout(), translateBudgetMs: parseTranslateBudget(), enabled: true
  };
  await chrome.storage.local.set({
    provider: selected,
    providerConfig,
    bridgeUrl: providerConfig.kind === "bridge" ? providerConfig.baseUrl : bridgeUrl?.value.trim(),
    openaiBaseUrl: providerConfig.kind === "openai" ? providerConfig.baseUrl : openaiBaseUrl?.value.trim(),
    openaiModel: normalizeOpenAIModel(openaiModel?.value),
    // An untouched blank field preserves the stored key unless defaults were requested.
    ...(resetKey || openaiApiKey!.value ? { openaiApiKey: openaiApiKey!.value } : {}),
    targetLang: languagePicker.value,
    sourceLang: DEFAULT_SETTINGS.sourceLang,
    glossary: entries,
    debug: debug?.checked === true,
    pageVisionFallback: pageVisionFallback.checked,
    ...(enabledEdited ? { enabled: master.checked } : {}),
    ...(autoEdited ? { autoTranslate: autoTranslate!.checked } : {})
  });
  return skipped;
}

function parseBatchTimeout(): number {
  const value = Number(batchTimeoutMs?.value);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : DEFAULT_HTTP_BATCH_TIMEOUT_MS;
}

function parseTranslateBudget(): number {
  return providerTranslationBudgetMs({ kind: "openai", translateBudgetMs: Number(translateBudgetMs?.value) });
}

function updateProviderFields(): void {
  const openai = provider?.value === "openai";
  document.querySelector<HTMLElement>("#bridgeFields")!.hidden = openai;
  document.querySelector<HTMLElement>("#openaiFields")!.hidden = !openai;
  document.querySelector<HTMLElement>("#visionHelp")!.hidden = !openai;
  document.querySelector<HTMLElement>("#visionLocal")!.hidden = openai;
  document.querySelector<HTMLElement>("#modelFields")!.hidden = !openai;
  batchTimeoutRow!.hidden = translateBudgetRow!.hidden = !openai;
}

async function testConnection(): Promise<void> {
  const openai = provider?.value === "openai";
  const key = openaiApiKey?.value.trim();
  if (openai && !key) {
    message(connection, "请先填写 API Key", "error");
    return;
  }
  const restoreFocus = rememberFocus();
  testButton.disabled = true;
  message(connection, "测试中…");
  try {
    const url = (provider?.value === "openai" ? openaiBaseUrl?.value : bridgeUrl?.value)?.trim();
    if (!url || !/^https?:\/\//i.test(url) || !URL.canParse(url)) {
      message(connection, "地址需以 https:// 或 http:// 开头", "error");
      return;
    }
    const base = url.replace(/\/+$/, "");
    const target = `${base}/${openai ? "chat/completions" : "health"}`;
    // Use the current inputs so the test validates unsaved key/model changes too.
    const response = await fetch(target, {
      method: openai ? "POST" : "GET",
      credentials: "omit",
      signal: AbortSignal.timeout(15_000),
      ...(openai ? {
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: openaiModel?.value.trim(), messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false })
      } : {})
    });
    // Ignore replies after another edit. Server bodies may echo sensitive inputs.
    if (connection.textContent) {
      const ok = openai ? response.status === 200 : response.ok;
      const success = openai ? "连接成功" : `连接成功（${response.status}）`;
      message(connection, ok ? success : connectionError(response.status, openai), ok ? "success" : "error");
    }
  } catch (error) {
    if (connection.textContent) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      message(connection, timedOut ? "连接超时，请稍后重试" : "连接失败，请检查网络和服务地址", "error");
    }
  } finally {
    testButton.disabled = false;
    restoreFocus();
  }
}

function connectionError(status: number, openai: boolean): string {
  const prefix = `连接失败（${status}）：`;
  if (status === 429) return prefix + "请求过多，请稍后重试";
  if (status >= 500) return prefix + "服务暂不可用，请稍后重试";
  if (!openai) return prefix + "请检查服务地址和运行状态";
  if (status === 401) return prefix + "API Key 无效";
  if (status === 403) return prefix + "请检查密钥权限";
  return prefix + "请检查服务地址和模型名称";
}
