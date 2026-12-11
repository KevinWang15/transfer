// Transfer only runs in secure contexts, where the async Clipboard API exists.
export function copyText(value) {
  return navigator.clipboard.writeText(String(value));
}
