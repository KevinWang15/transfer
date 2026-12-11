import { CRYPTO_LABELS, KDF_DEFAULTS, isValidKdf } from "../shared/protocol.js";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  randomBytes,
  utf8,
} from "./encoding.js";

const SESSION_ID_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

// Browsers expose WebCrypto only on HTTPS pages and localhost.
export function hasWebCrypto() {
  return Boolean(window.isSecureContext && window.crypto?.subtle);
}

// Session IDs only route requests: the password protects the content. They
// are random so that a session cannot be found or claimed by guessing.
export function createSessionId() {
  const bytes = randomBytes(20);
  let id = "";
  for (let index = 0; index < bytes.length; index += 1) {
    if (index && index % 5 === 0) id += "-";
    id += SESSION_ID_ALPHABET[bytes[index] & 31];
  }
  return id;
}

// API requests and stored records identify a session only by this digest.
// (The page URL still carries the session ID, so it can appear in web server
// or proxy access logs; it is a locator, not a secret.)
export async function roomIdForSession(sessionId) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    utf8(`${CRYPTO_LABELS.room}\n${String(sessionId).trim()}`)
  );
  return bytesToBase64Url(digest);
}

export function createKeyParameters() {
  return {
    salt: bytesToBase64Url(randomBytes(16)),
    kdf: { ...KDF_DEFAULTS },
  };
}

function normalizePassword(password) {
  return String(password).normalize("NFC");
}

async function deriveMasterKey(password, { salt, kdf }) {
  if (!isValidKdf(kdf)) {
    throw new Error("This session uses unsupported key settings.");
  }
  const material = await crypto.subtle.importKey(
    "raw",
    utf8(normalizePassword(password)),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: kdf.hash,
      salt: base64UrlToBytes(salt),
      iterations: kdf.iterations,
    },
    material,
    256
  );
  return new Uint8Array(bits);
}

// Split one password-derived secret into independent keys: one encrypts
// content and never leaves the browser; the other proves knowledge of the
// password to the server, which stores only its SHA-256 hash.
export async function sessionKeysFromMaster(master) {
  const base = await crypto.subtle.importKey("raw", master, "HKDF", false, [
    "deriveKey",
    "deriveBits",
  ]);
  const hkdf = (info) => ({
    name: "HKDF",
    hash: "SHA-256",
    salt: new Uint8Array(0),
    info: utf8(info),
  });
  const [messageKey, tokenBits] = await Promise.all([
    crypto.subtle.deriveKey(
      hkdf(CRYPTO_LABELS.messageKey),
      base,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    ),
    crypto.subtle.deriveBits(hkdf(CRYPTO_LABELS.accessToken), base, 256),
  ]);
  return { messageKey, token: bytesToBase64Url(tokenBits) };
}

export async function deriveSessionKeys(password, parameters) {
  const master = await deriveMasterKey(password, parameters);
  return { master, ...(await sessionKeysFromMaster(master)) };
}
