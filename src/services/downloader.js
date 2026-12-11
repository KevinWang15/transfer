import ApiClient from "../apiclient/apiClient.js";
import { decryptStream, importFileKey } from "../crypto/fileCrypto.js";
import {
  streamingDownloadsAvailable,
  streamDownload,
} from "./streamingDownloads.js";

// Decrypts a file in the page and returns it as a Blob. Each chunk becomes
// its own Blob so the browser can move decrypted data out of the JS heap.
export async function decryptToBlob(vault, message, { onProgress } = {}) {
  const { file, mime } = message.data;
  const response = await ApiClient.fetchFile(
    vault.roomId,
    vault.token,
    file.uploadId
  );
  const key = await importFileKey(file.key);
  const reader = response.body.getReader();
  const parts = [];
  let received = 0;
  try {
    for await (const plaintext of decryptStream(reader, file, key)) {
      parts.push(new Blob([plaintext]));
      received += plaintext.byteLength;
      onProgress?.(file.size ? received / file.size : 1);
    }
  } finally {
    reader.cancel().catch(() => {});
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
