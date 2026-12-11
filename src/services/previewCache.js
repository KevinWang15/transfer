import { decryptToBlob } from "./downloader.js";

// Decrypted image previews, kept as object URLs so scrolling and re-renders
// don't decrypt the same image twice. Oldest entries are released first.
const MAX_ENTRIES = 24;
const entries = new Map();

function evict() {
  while (entries.size > MAX_ENTRIES) {
    const [key, entry] = entries.entries().next().value;
    entries.delete(key);
    entry.then((url) => URL.revokeObjectURL(url)).catch(() => {});
  }
}

export function decryptedPreviewUrl(vault, message, mime) {
  const key = `${vault.roomId}/${message.data.file.uploadId}`;
  if (entries.has(key)) {
    const entry = entries.get(key);
    entries.delete(key);
    entries.set(key, entry);
    return entry;
  }
  const entry = decryptToBlob(vault, message).then((blob) =>
    URL.createObjectURL(blob.slice(0, blob.size, mime))
  );
  entry.catch(() => entries.delete(key));
  entries.set(key, entry);
  evict();
  return entry;
}
