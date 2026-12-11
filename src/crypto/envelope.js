import {
  CRYPTO_LABELS,
  GCM_IV_BYTES,
  GCM_TAG_BYTES,
  MESSAGE_ENVELOPE_VERSION,
  MESSAGE_MAX_PADDED_BYTES,
  MESSAGE_MIN_PADDED_BYTES,
} from "../shared/protocol.js";
import {
  base64ToBytes,
  bytesToBase64,
  concatBytes,
  fromUtf8,
  randomBytes,
  utf8,
} from "./encoding.js";

export class MessageTooLargeError extends Error {
  constructor() {
    super("This message is too long to send.");
    this.name = "MessageTooLargeError";
  }
}

// Binds each envelope to its format version and its session.
function additionalData(version, roomId) {
  return utf8(`${CRYPTO_LABELS.message}\n${version}\n${roomId}`);
}

export function paddedLength(length) {
  let size = MESSAGE_MIN_PADDED_BYTES;
  while (size < length) size *= 2;
  return size;
}

function pad(json) {
  const bytes = utf8(json);
  const required = bytes.length + 4;
  if (required > MESSAGE_MAX_PADDED_BYTES) throw new MessageTooLargeError();
  const padded = new Uint8Array(paddedLength(required));
  new DataView(padded.buffer).setUint32(0, bytes.length);
  padded.set(bytes, 4);
  return padded;
}

function unpad(padded) {
  const length = new DataView(
    padded.buffer,
    padded.byteOffset,
    padded.byteLength
  ).getUint32(0);
  if (length > padded.byteLength - 4) {
    throw new Error("Encrypted message is malformed");
  }
  return fromUtf8(padded.subarray(4, 4 + length));
}

export async function sealMessage(messageKey, roomId, payload) {
  const iv = randomBytes(GCM_IV_BYTES);
  const ciphertext = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: additionalData(MESSAGE_ENVELOPE_VERSION, roomId),
    },
    messageKey,
    pad(JSON.stringify(payload))
  );
  return bytesToBase64(
    concatBytes(
      Uint8Array.of(MESSAGE_ENVELOPE_VERSION),
      iv,
      new Uint8Array(ciphertext)
    )
  );
}

export async function openMessage(messageKey, roomId, envelope) {
  const bytes = base64ToBytes(envelope);
  if (
    bytes.length < 1 + GCM_IV_BYTES + GCM_TAG_BYTES ||
    bytes[0] !== MESSAGE_ENVELOPE_VERSION
  ) {
    throw new Error("Unsupported encrypted message");
  }
  const plaintext = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: bytes.subarray(1, 1 + GCM_IV_BYTES),
      additionalData: additionalData(bytes[0], roomId),
    },
    messageKey,
    bytes.subarray(1 + GCM_IV_BYTES)
  );
  const payload = JSON.parse(unpad(new Uint8Array(plaintext)));
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Encrypted message is malformed");
  }
  return payload;
}
