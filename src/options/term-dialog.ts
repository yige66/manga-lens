import { inspectGlossary, serializeGlossary } from "./glossary.js";
import { MAX_GLOSSARY_ENTRIES, MAX_TERM_LENGTH } from "../shared/validation.js";

/** Edit a single mapping in isolation. Only a valid submission changes the page draft.
 * Native showModal handles Escape, Tab containment and making the background inert. */
export function installTermDialog(glossary: HTMLTextAreaElement, onAdded: () => void): HTMLDialogElement {
  const opener = document.querySelector<HTMLButtonElement>("#addTerm")!;
  const dialog = document.querySelector<HTMLDialogElement>("#termDialog")!;
  const form = document.querySelector<HTMLFormElement>("#termForm")!;
  const source = document.querySelector<HTMLInputElement>("#termFrom")!;
  const target = document.querySelector<HTMLInputElement>("#termTo")!;
  const error = document.querySelector<HTMLElement>("#termError")!;

  function clearError() {
    error.textContent = "";
    source.removeAttribute("aria-invalid");
    target.removeAttribute("aria-invalid");
  }

  function invalid(field: HTMLInputElement, hint: string) {
    field.setAttribute("aria-invalid", "true");
    error.textContent = hint;
    field.focus();
  }

  opener.addEventListener("click", () => {
    source.value = target.value = "";
    clearError();
    dialog.showModal();
    source.focus();
  });
  document.querySelector("#cancelTerm")!.addEventListener("click", () => dialog.close());
  dialog.addEventListener("click", event => { if (event.target === dialog) dialog.close(); });
  dialog.addEventListener("close", () => opener.focus({ preventScroll: true }));
  form.addEventListener("input", clearError);
  form.addEventListener("submit", event => {
    event.preventDefault();
    clearError();
    const from = source.value.trim();
    const to = target.value.trim();
    if (!from) return invalid(source, "请填写原文");
    if (!to) return invalid(target, "请填写译文");
    if (/[=\r\n]/.test(from)) return invalid(source, "请移除原文中的等号或换行");
    if (/[\r\n]/.test(to)) return invalid(target, "请将译文写在一行内");
    if (from.length > MAX_TERM_LENGTH || to.length > MAX_TERM_LENGTH) {
      return invalid(from.length > MAX_TERM_LENGTH ? source : target, `请将每项缩短到 ${MAX_TERM_LENGTH} 个字符以内`);
    }
    const { entries } = inspectGlossary(glossary.value);
    if (entries.some(entry => entry.from.toLowerCase() === from.toLowerCase())) {
      return invalid(source, "原文已存在，请更换原文或在词表中修改译文");
    }
    if (entries.length >= MAX_GLOSSARY_ENTRIES) return invalid(source, `词表已满 ${MAX_GLOSSARY_ENTRIES} 组，请先整理词表`);

    // Preserve the user's spacing and any lines still awaiting correction.
    const separator = glossary.value && !glossary.value.endsWith("\n") ? "\n" : "";
    glossary.value += separator + serializeGlossary([{ from, to }]);
    glossary.scrollTop = glossary.scrollHeight;
    dialog.close();
    onAdded();
  });
  return dialog;
}
