import type { OverlayHost } from "./overlay-host.js";

type CardHost = Pick<OverlayHost, "mount" | "shadow" | "setCardBounds">;
type CardState = "loading" | "success" | "error";

/** One card per frame. Closing it or starting another selection invalidates pending replies. */
export function installTextCard(host: CardHost, enabled: () => boolean): () => void {
  let current: ReturnType<typeof createCard> | undefined;
  let pendingId: string | undefined;
  let timer: ReturnType<typeof setTimeout>;
  function hide() {
    clearTimeout(timer);
    current?.remove();
    current = undefined;
  }
  function dismiss() {
    pendingId = undefined;
    hide();
  }
  chrome.runtime.onMessage.addListener((message) => {
    if (!enabled() || message?.type !== "ML_SHOW_TEXT_TRANSLATION" || typeof message.text !== "string" || typeof message.translation !== "string") return;
    // Older senders have no state or ID. An explicit success can contain the error prefix as text.
    const state = message.state ?? (message.translation.startsWith("翻译失败：") ? "error" : "success");
    if (state !== "loading" && state !== "success" && state !== "error") return;
    const id = message.requestId;
    if (id !== undefined && (typeof id !== "string" || !id)) return;
    if (id && state !== "loading" && id !== pendingId) return;
    if (!id || state === "loading") dismiss();
    pendingId = state === "loading" ? id : undefined;
    current ??= createCard(host, dismiss);
    current.update(state, message.translation);
    clearTimeout(timer);
    // A slow provider can still deliver a result after the loading notice expires.
    timer = setTimeout(hide, 20_000);
  });
  return dismiss;
}

function createCard(host: CardHost, dismiss: () => void) {
  const selection = document.getSelection();
  const rect = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0).getBoundingClientRect() : null;
  const card = document.createElement("div");
  card.className = "ml-text-translation";
  card.setAttribute("role", "status");
  const title = document.createElement("strong");
  title.className = "ml-text-title";
  const body = document.createElement("div");
  body.className = "ml-text-body";
  body.dir = "auto";
  const close = document.createElement("button");
  close.type = "button";
  close.className = "ml-text-close primary";
  close.textContent = "×";
  close.setAttribute("aria-label", "关闭译文");
  card.append(title, body, close);
  host.mount();
  host.shadow.append(card);

  function position() {
    const x = rect?.left ?? (window.innerWidth - card.offsetWidth) / 2;
    const below = (rect?.bottom ?? 8) + 8;
    const bottomLimit = window.innerHeight - card.offsetHeight - 8;
    const y = rect && below > bottomLimit ? rect.top - card.offsetHeight - 8 : below;
    const left = Math.max(8, Math.min(x, window.innerWidth - card.offsetWidth - 8));
    const top = Math.max(8, Math.min(y, bottomLimit));
    card.style.left = `${left}px`;
    card.style.top = `${top}px`;
    host.setCardBounds({ x: left, y: top, w: card.offsetWidth, h: card.offsetHeight });
  }
  const outside = (event: MouseEvent) => { if (!event.composedPath().includes(card)) dismiss(); };
  close.addEventListener("click", dismiss);
  card.addEventListener("keydown", event => { if (event.key === "Escape") dismiss(); });
  document.addEventListener("click", outside, true);
  window.addEventListener("resize", position);
  return {
    update(state: CardState, translation: string) {
      card.setAttribute("data-state", state);
      card.setAttribute("aria-busy", String(state === "loading"));
      title.textContent = state === "error" ? "翻译失败" : "划词翻译";
      body.textContent = state === "error" ? translation.replace(/^翻译失败：/, "") : translation;
      position();
    },
    remove() {
      document.removeEventListener("click", outside, true);
      window.removeEventListener("resize", position);
      card.remove();
      host.setCardBounds();
    }
  };
}
