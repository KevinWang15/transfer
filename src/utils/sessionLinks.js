import { isValidSessionId } from "../shared/protocol.js";
import { BASE_PATH } from "./basePath.js";

// Accepts a session link (…/s/<id>, under any base path) or a bare session ID.
export function parseSessionReference(value) {
  const input = String(value || "").trim();
  let id = input;
  if (/^https?:\/\//i.test(input)) {
    try {
      const match = /^(?:\/[^/]+)*\/s\/([^/]+)\/?$/.exec(
        new URL(input).pathname
      );
      if (!match) return null;
      id = decodeURIComponent(match[1]).trim();
    } catch {
      return null;
    }
  }
  return isValidSessionId(id) ? id : null;
}

export function sessionUrl(sessionId, origin = window.location.origin) {
  return `${origin}${BASE_PATH}/s/${encodeURIComponent(sessionId)}`;
}
