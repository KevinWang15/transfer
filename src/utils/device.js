import { bytesToBase64Url, randomBytes } from "../crypto/encoding.js";

const DEVICE_STORAGE_KEY = "transfer.device";

export function describeUserAgent(userAgent = "") {
  const ua = String(userAgent);
  const platform = /iPhone/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua) || (/Macintosh/.test(ua) && /Mobile\//.test(ua))
    ? "iPad"
    : /Android/.test(ua)
    ? "Android"
    : /CrOS/.test(ua)
    ? "ChromeOS"
    : /Windows/.test(ua)
    ? "Windows"
    : /Mac OS X|Macintosh/.test(ua)
    ? "Mac"
    : /Linux/.test(ua)
    ? "Linux"
    : "";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /OPR\//.test(ua)
    ? "Opera"
    : /Firefox\/|FxiOS\//.test(ua)
    ? "Firefox"
    : /Chrome\/|CriOS\//.test(ua)
    ? "Chrome"
    : /Safari\//.test(ua)
    ? "Safari"
    : "";
  if (browser && platform) return `${browser} on ${platform}`;
  return browser || platform || "Browser";
}

let cached;

// A random per-browser ID lets each device recognize its own messages. It is
// only ever sent inside encrypted messages.
export function getDevice() {
  if (cached) return cached;
  const name = describeUserAgent(navigator.userAgent);
  try {
    const stored = JSON.parse(
      window.localStorage.getItem(DEVICE_STORAGE_KEY) || "null"
    );
    if (stored && typeof stored.id === "string" && stored.id.length >= 16) {
      cached = { id: stored.id, name };
      return cached;
    }
  } catch {
    // Use a page-scoped identity below.
  }
  cached = { id: bytesToBase64Url(randomBytes(16)), name };
  try {
    window.localStorage.setItem(
      DEVICE_STORAGE_KEY,
      JSON.stringify({ id: cached.id })
    );
  } catch {
    // Messages from this page are still recognized until it reloads.
  }
  return cached;
}
