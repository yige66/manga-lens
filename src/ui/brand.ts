export function applyBrand(): void {
  document.querySelector<HTMLImageElement>("#logo-mark")!.src = chrome.runtime.getURL("assets/brand/manga-lens.svg");
}
