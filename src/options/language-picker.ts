// The code is the storage and provider value. Search aliases never replace a saved custom value.
const languages = [
  ["zh-CN", "简体中文", "Simplified Chinese", "简中", "簡體中文"],
  ["zh-TW", "繁体中文", "Traditional Chinese", "繁中", "繁體中文"],
  ["en", "英语", "English", "英文"],
  ["ja", "日语", "日本語", "Japanese", "日文"],
  ["ko", "韩语", "한국어", "Korean", "韩文"],
  ["fr", "法语", "Français", "French", "法文"],
  ["de", "德语", "Deutsch", "German", "德文"],
  ["es", "西班牙语", "Español", "Spanish", "西语"],
  ["ru", "俄语", "Русский", "Russian", "俄文"],
  ["pt", "葡萄牙语", "Português", "Portuguese", "葡语"],
  ["it", "意大利语", "Italiano", "Italian"],
  ["ar", "阿拉伯语", "العربية", "Arabic"],
  ["th", "泰语", "ไทย", "Thai"],
  ["vi", "越南语", "Tiếng Việt", "Vietnamese"]
];

function searchKey(value: string): string {
  return value.normalize("NFKD").toLowerCase().replace(/[\p{M}\s_-]/gu, "");
}

/** Keep the search draft separate from the committed value. Only an option click or Enter
 * commits a suggestion, so a partial search cannot leak into a provider request on blur. */
export function installLanguagePicker(input: HTMLInputElement, onChange: () => void) {
  const list = document.querySelector<HTMLUListElement>("#languageList")!;
  const name = document.querySelector<HTMLElement>("#languageName")!;
  let selected = "";
  let active = -1;
  let expanded = false;

  function setValue(code: string) {
    selected = code;
    input.value = code;
    name.textContent = languages.find(([value]) => value === code)?.[1] ?? "";
    name.hidden = !name.textContent;
    if (!expanded) return;
    expanded = false;
    list.hidden = true;
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
    window.removeEventListener("resize", position);
    window.removeEventListener("scroll", position);
  }

  function choose(code: string) {
    const changed = code !== selected;
    setValue(code);
    input.focus({ preventScroll: true });
    input.select();
    if (changed) onChange();
  }

  // The sticky footer takes up part of the visible screen on narrow readers.
  function position() {
    const rect = input.getBoundingClientRect();
    const bottom = Math.min(window.innerHeight, document.querySelector("footer")!.getBoundingClientRect().top);
    const below = bottom - rect.bottom;
    const above = below < 240 && rect.top > below;
    list.toggleAttribute("data-above", above);
    list.style.setProperty("--room", `${Math.max(60, (above ? rect.top : below) - 14)}px`);
  }

  function open(query = "") {
    const filter = searchKey(query);
    const matches = languages.filter(row => row.some(alias => searchKey(alias).includes(filter)));
    // For example, "es" is a substring of "Chinese" as well as the Spanish code.
    if (filter) matches.sort(([a], [b]) => Number(searchKey(b) === filter) - Number(searchKey(a) === filter));
    if (!matches.length) matches.push([query.trim(), "自定义", ""]);
    active = filter ? -1 : matches.findIndex(([code]) => code === selected);
    input.removeAttribute("aria-activedescendant");
    list.replaceChildren(...matches.map(([code, label, native], index) => {
      const option = document.createElement("li");
      option.id = `language-option-${index}`;
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", String(index === active));
      option.dataset.code = code;
      const title = document.createElement("strong");
      const alias = document.createElement("span");
      const tag = document.createElement("b");
      title.textContent = label;
      alias.textContent = native;
      if (native) alias.lang = code.startsWith("zh-") ? "en" : code;
      tag.textContent = code;
      tag.dir = "auto";
      option.append(title, alias, tag);
      option.addEventListener("click", () => choose(code));
      return option;
    }));
    list.hidden = false;
    list.scrollTop = 0;
    name.hidden = true;
    input.setAttribute("aria-expanded", "true");
    position();
    if (active >= 0) {
      const option = list.children[active];
      input.setAttribute("aria-activedescendant", option.id);
      option.scrollIntoView({ block: "nearest" });
    }
    if (!expanded) {
      expanded = true;
      window.addEventListener("resize", position);
      window.addEventListener("scroll", position, { passive: true });
    }
  }

  input.addEventListener("focus", () => input.select());
  input.addEventListener("click", () => {
    if (!expanded) { input.select(); open(); }
  });
  input.addEventListener("input", () => open(input.value));
  // Keep focus on the editable combobox during a pointer selection or scrollbar drag.
  list.addEventListener("mousedown", event => event.preventDefault());
  input.addEventListener("blur", () => setValue(selected));
  input.addEventListener("keydown", event => {
    if (event.isComposing || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!expanded) open();
      const count = list.children.length;
      active = event.key === "ArrowDown" ? (active + 1) % count : active <= 0 ? count - 1 : active - 1;
      Array.from(list.children).forEach((el, i) => el.setAttribute("aria-selected", String(i === active)));
      const option = list.children[active];
      input.setAttribute("aria-activedescendant", option.id);
      option.scrollIntoView({ block: "nearest" });
    } else if (expanded && event.key === "Enter") {
      event.preventDefault();
      const option = list.children[Math.max(0, active)] as HTMLElement;
      choose(active < 0 && (!input.value.trim() || input.value === selected) ? selected : option.dataset.code!);
    } else if (expanded && event.key === "Escape") {
      event.preventDefault();
      setValue(selected);
      input.select();
    }
  });

  return { setValue, get value() { return selected; } };
}
