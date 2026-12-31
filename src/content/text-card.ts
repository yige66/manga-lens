import type { OverlayHost } from "./overlay-host.js";

/** One card per frame. Replacing or disabling it releases both dismissal handlers. */
export function installTextCard(host: Pick<OverlayHost, "mount" | "shadow">, enabled: () => boolean): () => void {
  let dismiss = () => {};
  chrome.runtime.onMessage.addListener((message) => {
    if (!enabled() || message?.type !== "ML_SHOW_TEXT_TRANSLATION" || typeof message.text !== "string" || typeof message.translation !== "string") return;
    dismiss();
    const selection = document.getSelection();
    const rect = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0).getBoundingClientRect() : null;
    const card = document.createElement("div");
    card.className = "ml-text-translation";
    card.setAttribute("role", "status");
    card.style.cssText = `position:fixed;z-index:2147483647;pointer-events:auto;box-sizing:border-box;
      max-width:min(320px, calc(100vw - 16px));max-height:min(50vh, 320px);overflow:auto;
      padding:12px 40px 12px 14px;border:1px solid #121212;background:#F7F3EA;color:#121212;
      white-space:pre-wrap;overflow-wrap:anywhere;font:15px/1.6 system-ui,sans-serif;`;
    card.textContent = message.translation;
    const close = document.createElement("button");
    close.type = "button";
    close.textContent = "×";
    close.setAttribute("aria-label", "关闭译文");
    close.style.cssText = "position:absolute;top:6px;right:6px;background:#B23A2E;color:white;border:0;width:26px;height:26px;cursor:pointer;font:20px/1 system-ui";
    card.append(close);
    host.mount();
    host.shadow.append(card);
    const x = rect?.left ?? (window.innerWidth - card.offsetWidth) / 2;
    const below = (rect?.bottom ?? 8) + 8;
    const bottomLimit = window.innerHeight - card.offsetHeight - 8;
    const y = rect && below > bottomLimit ? rect.top - card.offsetHeight - 8 : below;
    card.style.left = `${Math.max(8, Math.min(x, window.innerWidth - card.offsetWidth - 8))}px`;
    card.style.top = `${Math.max(8, Math.min(y, bottomLimit))}px`;

    const outside = (event: MouseEvent) => { if (!event.composedPath().includes(card)) dismiss(); };
    const timer = setTimeout(() => dismiss(), 20_000);
    dismiss = () => {
      clearTimeout(timer);
      document.removeEventListener("click", outside, true);
      card.remove();
      dismiss = () => {};
    };
    close.addEventListener("click", dismiss);
    document.addEventListener("click", outside, true);
  });
  return () => dismiss();
}
