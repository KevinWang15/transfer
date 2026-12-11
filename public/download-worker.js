/* Transfer streaming-download worker.
 *
 * The page registers a download (file key, chunk layout, and the session
 * access token) over a MessageChannel, then navigates a hidden frame to
 * /__transfer/download/<id>/<name>. This worker answers that navigation with
 * a stream that fetches the ciphertext and decrypts it chunk by chunk, so the
 * browser saves the plaintext straight to disk. Keep the chunk format in sync
 * with src/crypto/fileCrypto.js and CRYPTO_LABELS.chunk.
 */
const PREFIX = "/__transfer/download/";
const CHUNK_LABEL = "transfer/chunk";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const REGISTRATION_TTL_MS = 30000;
const pending = new Map();
const encoder = new TextEncoder();

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) =>
  event.waitUntil(self.clients.claim())
);

self.addEventListener("message", (event) => {
  const { data } = event;
  const port = event.ports[0];
  if (data?.type !== "transfer-register-download" || !port) return;
  const now = Date.now();
  for (const [id, entry] of pending) {
    if (entry.expires < now) pending.delete(id);
  }
  pending.set(data.id, { ...data, port, expires: now + REGISTRATION_TTL_MS });
  port.postMessage({ type: "registered" });
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(PREFIX)) {
    return;
  }
  const id = url.pathname.slice(PREFIX.length).split("/")[0];
  const download = pending.get(id);
  pending.delete(id);
  event.respondWith(
    download && download.expires >= Date.now()
      ? respond(download)
      : textResponse(404, "This download link has expired.")
  );
});

function textResponse(status, text) {
  return new Response(text, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

function base64UrlToBytes(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "===".slice((normalized.length + 3) % 4));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function contentDisposition(filename) {
  const ascii = filename.replace(/[^\x20-\x7e]|["\\]/g, "_") || "download";
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function concat(parts, total) {
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.byteLength;
  }
  return joined;
}

async function respond({ port, file, url, token, filename }) {
  port.postMessage({ type: "started" });

  let key;
  let response;
  try {
    key = await crypto.subtle.importKey(
      "raw",
      base64UrlToBytes(file.key),
      { name: "AES-GCM" },
      false,
      ["decrypt"]
    );
    response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok) throw new Error(`The server returned ${response.status}`);
  } catch (error) {
    port.postMessage({ type: "error", message: error.message });
    return textResponse(502, "The file could not be downloaded.");
  }

  const reader = response.body.getReader();
  const encryptedChunkBytes = file.chunkSize + IV_BYTES + TAG_BYTES;
  let buffered = [];
  let bufferedBytes = 0;
  let index = 0;
  let delivered = 0;
  let finished = false;

  const finish = (type, message) => {
    if (finished) return;
    finished = true;
    reader.cancel().catch(() => {});
    port.postMessage({ type, message });
  };

  const nextEncryptedChunk = async () => {
    while (bufferedBytes < encryptedChunkBytes) {
      const { done, value } = await reader.read();
      if (done) throw new Error("The encrypted file ended early");
      buffered.push(value);
      bufferedBytes += value.byteLength;
    }
    const joined = concat(buffered, bufferedBytes);
    const rest = joined.subarray(encryptedChunkBytes);
    buffered = rest.byteLength ? [rest] : [];
    bufferedBytes = rest.byteLength;
    return joined.subarray(0, encryptedChunkBytes);
  };

  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const encrypted = await nextEncryptedChunk();
        const plaintext = new Uint8Array(
          await crypto.subtle.decrypt(
            {
              name: "AES-GCM",
              iv: encrypted.subarray(0, IV_BYTES),
              additionalData: encoder.encode(
                `${CHUNK_LABEL}\n${file.uploadId}\n${index}\n${
                  index === file.totalChunks - 1 ? 1 : 0
                }`
              ),
            },
            key,
            encrypted.subarray(IV_BYTES)
          )
        );
        const length = Math.max(
          0,
          Math.min(file.chunkSize, file.size - index * file.chunkSize)
        );
        if (length) controller.enqueue(plaintext.subarray(0, length));
        index += 1;
        delivered += length;
        port.postMessage({
          type: "progress",
          progress: file.size ? delivered / file.size : 1,
        });
        if (index >= file.totalChunks) {
          controller.close();
          finish("done");
        }
      } catch (error) {
        controller.error(error);
        finish("error", "The file could not be decrypted");
      }
    },
    cancel() {
      finish("cancelled");
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": contentDisposition(filename),
      "Content-Length": String(file.size),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
