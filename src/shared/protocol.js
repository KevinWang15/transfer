// Shared by the browser and the server. Keep this module dependency-free.

// Domain-separation labels for key derivation and authenticated data. The
// download service worker (public/download-worker.js) repeats `chunk`.
export const CRYPTO_LABELS = Object.freeze({
  room: "transfer/room",
  messageKey: "transfer/message-key",
  accessToken: "transfer/access-token",
  message: "transfer/message",
  chunk: "transfer/chunk",
});

export const SOCKET_EVENTS = Object.freeze({
  messageCreated: "message:created",
  messageDeleted: "message:deleted",
  roomCleared: "room:cleared",
});

// Session IDs are what people share; they appear in page URLs and, for the
// password API, as the HTTP Basic username (which cannot contain ":").
export const MAX_SESSION_ID_LENGTH = 128;

export function isValidSessionId(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_SESSION_ID_LENGTH &&
    !/[\s/:]/.test(value)
  );
}

// Room IDs are base64url SHA-256 digests (43 characters).
export const ROOM_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;
// Access tokens are 32 random-looking bytes, base64url encoded.
export const ACCESS_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const SALT_PATTERN = /^[A-Za-z0-9_-]{22}$/;
export const CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
export const UPLOAD_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const KDF_DEFAULTS = Object.freeze({
  name: "PBKDF2",
  hash: "SHA-256",
  iterations: 600000,
});
const KDF_MIN_ITERATIONS = 100000;
// The server derives keys for the command-line API, so this also bounds the
// CPU one request can cost.
const KDF_MAX_ITERATIONS = 2000000;

// AES-GCM: 12-byte IV prefix and 16-byte authentication tag suffix.
export const GCM_IV_BYTES = 12;
export const GCM_TAG_BYTES = 16;
export const CHUNK_OVERHEAD_BYTES = GCM_IV_BYTES + GCM_TAG_BYTES;

export const MIN_CHUNK_BYTES = 64 * 1024;
export const MAX_CHUNKS = 100000;

// Encrypted message envelopes are padded to power-of-two buckets so the
// server sees only a coarse size class.
export const MESSAGE_ENVELOPE_VERSION = 1;
export const MESSAGE_MIN_PADDED_BYTES = 512;
export const MESSAGE_MAX_PADDED_BYTES = 256 * 1024;
// version byte + IV + padded plaintext + tag, base64 encoded.
export const MESSAGE_MAX_ENVELOPE_CHARS =
  Math.ceil((1 + GCM_IV_BYTES + MESSAGE_MAX_PADDED_BYTES + GCM_TAG_BYTES) / 3) *
  4;

export const MIN_PASSWORD_LENGTH = 8;

export function isValidKdf(kdf) {
  return Boolean(
    kdf &&
      typeof kdf === "object" &&
      kdf.name === "PBKDF2" &&
      kdf.hash === "SHA-256" &&
      Number.isSafeInteger(kdf.iterations) &&
      kdf.iterations >= KDF_MIN_ITERATIONS &&
      kdf.iterations <= KDF_MAX_ITERATIONS
  );
}

export function encryptedChunkBytes(chunkSize) {
  return chunkSize + CHUNK_OVERHEAD_BYTES;
}
