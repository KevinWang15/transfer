const MAX_SESSION_ID_LENGTH = 128;

// Accepts a session link (/s/<id>) or a bare session ID.
export function parseSessionReference(value) {
  const input = String(value || "").trim();
  if (!input) return null;
  let id = input;
  if (/^https?:\/\//i.test(input)) {
    try {
      const match = /^\/s\/([^/]+)\/?$/.exec(new URL(input).pathname);
      if (!match) return null;
      id = decodeURIComponent(match[1]);
    } catch {
      return null;
    }
  }
  id = id.trim();
  return id && id.length <= MAX_SESSION_ID_LENGTH && !/[\s/]/.test(id)
    ? id
    : null;
}

export function sessionUrl(sessionId, origin = window.location.origin) {
  return `${origin}/s/${encodeURIComponent(sessionId)}`;
}
