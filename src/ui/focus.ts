/** A disabled or inert control loses keyboard focus while its request is pending.
 * Restore it only if the browser moved focus to the body and the user hasn't moved on. */
export function rememberFocus(): () => void {
  const target = document.activeElement;
  return () => {
    if (target?.isConnected && target instanceof HTMLElement && document.activeElement === document.body) {
      target.focus({ preventScroll: true });
    }
  };
}
