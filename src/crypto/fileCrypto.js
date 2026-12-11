import {
  CHUNK_OVERHEAD_BYTES,
  CRYPTO_LABELS,
  GCM_IV_BYTES,
  MIN_CHUNK_BYTES,
} from "../shared/protocol.js";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  concatBytes,
  randomBytes,
  toBytes,
  utf8,
} from "./encoding.js";

// Each file gets its own random key, which travels to other devices only
// inside the encrypted file message. Chunks are padded to a fixed size so the
// server learns the file size only to within one chunk.
//
// Each chunk's authenticated data binds it to its file, its position, and
// whether it is the last chunk, so chunks can't be reordered, mixed between
// files, or truncated. Marking the last chunk (rather than including the
// total count) lets the server encrypt API uploads as they stream in.

export function createFileKey() {
  return bytesToBase64Url(randomBytes(32));
}

export function importFileKey(encodedKey) {
  return crypto.subtle.importKey(
    "raw",
    base64UrlToBytes(encodedKey),
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"]
  );
}

function chunkAdditionalData({ uploadId, index, final }) {
  return utf8(
    `${CRYPTO_LABELS.chunk}\n${uploadId}\n${index}\n${final ? 1 : 0}`
  );
}

// Small files use the smallest power-of-two chunk that fits them, so a
// 3 KiB note and a 40 KiB image look the same to the server.
export function chooseChunkSize(fileSize, configuredChunkSize) {
  const maximum = Math.max(MIN_CHUNK_BYTES, configuredChunkSize);
  if (fileSize >= maximum) return maximum;
  let size = MIN_CHUNK_BYTES;
  while (size < fileSize && size < maximum) size *= 2;
  return Math.min(size, maximum);
}

export function totalChunksFor(fileSize, chunkSize) {
  return Math.max(1, Math.ceil(fileSize / chunkSize));
}

export function plaintextChunkLength(fileSize, chunkSize, index) {
  return Math.max(0, Math.min(chunkSize, fileSize - index * chunkSize));
}

export async function encryptChunk(key, plaintext, chunk) {
  const padded = new Uint8Array(chunk.chunkSize);
  padded.set(toBytes(plaintext));
  const iv = randomBytes(GCM_IV_BYTES);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: chunkAdditionalData(chunk) },
    key,
    padded
  );
  return concatBytes(iv, new Uint8Array(ciphertext));
}

export async function decryptChunk(key, encrypted, chunk) {
  const bytes = toBytes(encrypted);
  if (bytes.byteLength !== chunk.chunkSize + CHUNK_OVERHEAD_BYTES) {
    throw new Error("Encrypted file chunk has an unexpected size");
  }
  const plaintext = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: bytes.subarray(0, GCM_IV_BYTES),
      additionalData: chunkAdditionalData(chunk),
    },
    key,
    bytes.subarray(GCM_IV_BYTES)
  );
  return new Uint8Array(plaintext).subarray(
    0,
    plaintextChunkLength(chunk.size, chunk.chunkSize, chunk.index)
  );
}

// Reads a ciphertext stream and yields each decrypted plaintext chunk in
// order. A resumed or ranged download passes the chunks it covers: the
// stream starts at chunk `firstIndex` and ends before `endIndex`.
export async function* decryptStream(
  reader,
  file,
  key,
  { firstIndex = 0, endIndex = file.totalChunks } = {}
) {
  const encryptedChunkBytes = file.chunkSize + CHUNK_OVERHEAD_BYTES;
  let buffered = [];
  let bufferedBytes = 0;
  let index = firstIndex;

  const take = () => {
    const joined = concatBytes(...buffered);
    const chunk = joined.subarray(0, encryptedChunkBytes);
    const rest = joined.subarray(encryptedChunkBytes);
    buffered = rest.byteLength ? [rest] : [];
    bufferedBytes = rest.byteLength;
    return chunk;
  };

  while (index < endIndex) {
    while (bufferedBytes < encryptedChunkBytes) {
      const { done, value } = await reader.read();
      if (done) throw new Error("The encrypted file ended early");
      buffered.push(value);
      bufferedBytes += value.byteLength;
    }
    yield await decryptChunk(key, take(), {
      uploadId: file.uploadId,
      index,
      final: index === file.totalChunks - 1,
      chunkSize: file.chunkSize,
      size: file.size,
    });
    index += 1;
  }
}
