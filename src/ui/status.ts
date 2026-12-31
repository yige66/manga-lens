const status = document.querySelector<HTMLElement>("#status")!;
let expiry: number | undefined;

// Leave failures visible until the reader can act. An edit also cancels any pending expiry.
export function showStatus(text: string, state: "success" | "error" | "" = ""): void {
  window.clearTimeout(expiry);
  status.toggleAttribute("data-expired", false);
  status.dataset.state = state;
  status.textContent = text;
  if (state === "success") {
    expiry = window.setTimeout(() => status.toggleAttribute("data-expired", true), 3000);
  }
}
