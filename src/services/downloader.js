import ApiClient from "../apiclient/apiClient.js";
import { decryptStream, importFileKey } from "../crypto/fileCrypto.js";
import { CHUNK_OVERHEAD_BYTES } from "../shared/protocol.js";
import {
  backoffDelay,
  TRANSFER_PATIENCE_MS,
  withRetry,
} from "../utils/retry.js";
import {
  streamingDownloadsAvailable,
  streamDownload,
} from "./streamingDownloads.js";

// Yields a file's decrypted chunks. If the connection drops, it resumes from
// the next whole chunk with a Range request, and gives up only after making
// no progress for TRANSFER_PATIENCE_MS.
export async function* decryptedChunks(vault, file) {
  const key = await importFileKey(file.key);
  const chunkBytes = file.chunkSize + CHUNK_OVERHEAD_BYTES;
  let next = 0;
  let stalledSince = null;
  for (let attempt = 0; next < file.totalChunks; attempt += 1) {
    const firstIndex = next;
    const reader = await withRetry(async () =>
      (
        await ApiClient.fetchFile(vault.roomId, vault.token, file.uploadId, {
          from: firstIndex * chunkBytes,
        })
      ).body.getReader()
    );
    try {
      for await (const plaintext of decryptStream(reader, file, key, {
        firstIndex,
      })) {
        next += 1;
        stalledSince = null;
        yield plaintext;
      }
    } catch (error) {
      // A chunk that fails authentication is tampered with: stop.
      if (error.name === "OperationError") throw error;
      stalledSince ??= Date.now();
      if (Date.now() - stalledSince > TRANSFER_PATIENCE_MS) throw error;
      await new Promise((resolve) =>
        setTimeout(resolve, backoffDelay(attempt))
      );
    } finally {
      reader.cancel().catch(() => {});
    }
  }
}

// Decrypts a file in the page and returns it as a Blob. Each chunk becomes
// its own Blob so the browser can move decrypted data out of the JS heap.
export async function decryptToBlob(vault, message, { onProgress } = {}) {
  const { file, mime } = message.data;
  const parts = [];
  let received = 0;
  for await (const plaintext of decryptedChunks(vault, file)) {
    parts.push(new Blob([plaintext]));
    received += plaintext.byteLength;
    onProgress?.(file.size ? received / file.size : 1);
  }
  return new Blob(parts, { type: mime || "application/octet-stream" });
}

function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60 * 1000);
}

// Saves a decrypted file. Large files stream through a service worker when
// the browser supports it, so they never have to fit in memory. Resolves to
// "cancelled" when the person cancels a streamed download.
export async function downloadFile(vault, message, { onProgress } = {}) {
  const { file, filename } = message.data;
  if (await streamingDownloadsAvailable()) {
    try {
      return await streamDownload({
        url: ApiClient.fileUrl(vault.roomId, file.uploadId),
        token: vault.token,
        file,
        filename,
        onProgress,
      });
    } catch (error) {
      if (error.code !== "STREAM_UNAVAILABLE") throw error;
    }
  }
  saveBlob(await decryptToBlob(vault, message, { onProgress }), filename);
  return "done";
}
