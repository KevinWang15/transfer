const SESSION_VIEWPORT_CLASS = "session-viewport";

// Pins the session page to the viewport (no document scrolling), which keeps
// the composer in place when mobile keyboards open.
export function installSessionViewport({
  root = document.documentElement,
  body = document.body,
  windowTarget = window,
} = {}) {
  const rootHadClass = root.classList.contains(SESSION_VIEWPORT_CLASS);
  const bodyHadClass = body.classList.contains(SESSION_VIEWPORT_CLASS);
  root.classList.add(SESSION_VIEWPORT_CLASS);
  body.classList.add(SESSION_VIEWPORT_CLASS);
  windowTarget.scrollTo(0, 0);

  return () => {
    if (!rootHadClass) root.classList.remove(SESSION_VIEWPORT_CLASS);
    if (!bodyHadClass) body.classList.remove(SESSION_VIEWPORT_CLASS);
  };
}
