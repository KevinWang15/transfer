// Server-side file encryption for the command-line API and MCP. Files are
// encrypted with the same format browsers use, as they stream in, so the
// plaintext never touches disk; downloads are decrypted as they stream out.
import crypto from "crypto";
import fs from "fs";
import { Readable } from "stream";
import { pipeline } from "stream/promises";

import {
  chooseChunkSize,
  createFileKey,
  decryptStream,
  encryptChunk,
  importFileKey,
} from "../../src/crypto/fileCrypto.js";
import { encryptedChunkBytes } from "../../src/shared/protocol.js";
import { previewableImageMimeType } from "../../src/utils/filePreview.js";
import config from "../config.js";
import { contentDisposition } from "../utils/contentDisposition.js";
import { HttpError } from "../utils/httpError.js";
import { addFileMessage, findMessageByBlob } from "./MessageService.js";
import { blobPath, stagingPath } from "./UploadService.js";

// Encrypts a byte stream into a staging file. Holds back one chunk so the
// last one can be marked, and picks a smaller padded chunk size when the
// whole file fits in one chunk.
export async function encryptToStaging(source) {
  const maxChunkSize = config.uploads.chunkSize;
  const uploadId = crypto.randomUUID();
  const fileKey = createFileKey();
  const key = await importFileKey(fileKey);
  const staging = stagingPath(uploadId);
  const handle = await fs.promises.open(staging, "wx");

  let size = 0;
  let chunkSize = null;
  let totalChunks = 0;
  const writeChunk = async (bytes, final) => {
    const encrypted = await encryptChunk(key, bytes, {
      uploadId,
      index: totalChunks,
      final,
      chunkSize,
    });
    await handle.write(encrypted);
    totalChunks += 1;
  };

  try {
    let parts = [];
    let partsBytes = 0;
    for await (const piece of source) {
      parts.push(piece);
      partsBytes += piece.length;
      size += piece.length;
      // More data follows this chunk, so it isn't the last one.
      while (partsBytes > maxChunkSize) {
        chunkSize = maxChunkSize;
        const joined = Buffer.concat(parts, partsBytes);
        await writeChunk(joined.subarray(0, maxChunkSize), false);
        const rest = joined.subarray(maxChunkSize);
        parts = rest.length ? [rest] : [];
        partsBytes = rest.length;
      }
    }
    chunkSize ??= chooseChunkSize(size, maxChunkSize);
    await writeChunk(Buffer.concat(parts, partsBytes), true);
    await handle.close();
  } catch (error) {
    await handle.close().catch(() => {});
    await fs.promises.unlink(staging).catch(() => {});
    throw error;
  }

  return { uploadId, fileKey, size, chunkSize, totalChunks };
}

export async function discardStaging(staged) {
  await fs.promises.unlink(stagingPath(staged.uploadId)).catch(() => {});
}

// Publishes a staged file and posts its encrypted file message.
export async function publishStaged(vault, staged, { name, mime }, { io }) {
  const published = blobPath(staged.uploadId);
  await fs.promises.rename(stagingPath(staged.uploadId), published);
  try {
    const envelope = await vault.sealFile({
      name,
      size: staged.size,
      mime,
      uploadId: staged.uploadId,
      chunkSize: staged.chunkSize,
      totalChunks: staged.totalChunks,
      key: staged.fileKey,
    });
    return await addFileMessage(
      vault.roomId,
      {
        clientId: staged.uploadId,
        envelope,
        blobId: staged.uploadId,
        blobSize: staged.totalChunks * encryptedChunkBytes(staged.chunkSize),
      },
      { io }
    );
  } catch (error) {
    await fs.promises.unlink(published).catch(() => {});
    throw error;
  }
}

export async function storeFile(vault, source, metadata, context) {
  const staged = await encryptToStaging(source);
  return publishStaged(vault, staged, metadata, context);
}

// Returns the decrypted metadata of a file in this session.
export async function openFile(vault, fileId) {
  const record = await findMessageByBlob(vault.roomId, fileId);
  if (!record) {
    throw new HttpError(404, "FILE_NOT_FOUND", "File was not found");
  }
  const message = await vault.openRecord(record);
  if (message.data.type !== "file") {
    throw new HttpError(422, "UNDECRYPTABLE", "This file can't be decrypted");
  }
  try {
    await fs.promises.access(blobPath(fileId));
  } catch {
    throw new HttpError(404, "FILE_NOT_FOUND", "File was not found");
  }
  return message.data;
}

async function* decryptedChunks({ file }) {
  const reader = Readable.toWeb(
    fs.createReadStream(blobPath(file.uploadId))
  ).getReader();
  try {
    yield* decryptStream(reader, file, await importFileKey(file.key));
  } finally {
    reader.cancel().catch(() => {});
  }
}

export async function readFile(vault, fileId, { maxBytes }) {
  const data = await openFile(vault, fileId);
  if (data.size > maxBytes) {
    throw new HttpError(
      413,
      "FILE_TOO_LARGE",
      `This file is larger than ${maxBytes} bytes. Download it from its URL with curl -u instead.`
    );
  }
  const parts = [];
  for await (const part of decryptedChunks(data)) parts.push(part);
  return { data, contents: Buffer.concat(parts) };
}

// Streams a decrypted file. Browser-safe images open inline unless
// `download` is set.
export async function sendFile(vault, fileId, response, { download = false }) {
  const data = await openFile(vault, fileId);
  const inlineType = download ? null : previewableImageMimeType(data.filename);
  response.status(200).set({
    "Content-Type": inlineType || "application/octet-stream",
    "Content-Length": String(data.size),
    "Content-Disposition": contentDisposition(
      data.filename,
      inlineType ? "inline" : "attachment"
    ),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  try {
    await pipeline(
      Readable.from(decryptedChunks(data), { objectMode: false }),
      response
    );
  } catch (error) {
    // Headers are already sent; all that's left is to cut the response.
    console.error("file download failed", fileId, error.message);
    response.destroy();
  }
}
