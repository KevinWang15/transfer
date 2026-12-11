// Server-side file encryption for the command-line API and MCP. Files are
// encrypted with the same format browsers use, as they stream in, so the
// plaintext never touches disk; downloads are decrypted as they stream out.
import crypto from "crypto";
import { Readable } from "stream";
import { pipeline } from "stream/promises";

import {
  chooseChunkSize,
  createFileKey,
  decryptStream,
  encryptChunk,
  importFileKey,
} from "../../src/crypto/fileCrypto.js";
import { openMessage, sealMessage } from "../../src/crypto/envelope.js";
import {
  encryptedChunkBytes,
  MAX_CHUNKS,
  UPLOAD_ID_PATTERN,
} from "../../src/shared/protocol.js";
import { previewableImageMimeType } from "../../src/utils/filePreview.js";
import config from "../config.js";
import { get, run } from "../database.js";
import {
  collectGarbage,
  isComplete,
  readChunks,
  storedChunkIndexes,
  writeChunk,
} from "../storage/index.js";
import { contentDisposition } from "../utils/contentDisposition.js";
import { HttpError } from "../utils/httpError.js";
import { parseRange, setRangeHeaders, sliceRange } from "../utils/range.js";
import { addFileMessage, findMessageByBlob } from "./MessageService.js";

// Encrypts a byte stream into the chunks of a new upload. Holds back one
// chunk so the last one can be marked, and picks a smaller padded chunk size
// when the whole file fits in one chunk.
export async function encryptToStaging(roomId, source) {
  const maxChunkSize = config.uploads.chunkSize;
  const uploadId = crypto.randomUUID();
  const fileKey = createFileKey();
  const key = await importFileKey(fileKey);

  let size = 0;
  let chunkSize = null;
  let totalChunks = 0;
  const writeNext = async (bytes, final) => {
    if (totalChunks === 0) {
      await run(
        `insert into uploads (id, room_id, chunk_size, total_chunks, status, updated_at)
         values (?, ?, ?, null, 'uploading', ?)`,
        [uploadId, roomId, chunkSize, Date.now()]
      );
    }
    const encrypted = await encryptChunk(key, bytes, {
      uploadId,
      index: totalChunks,
      final,
      chunkSize,
    });
    await writeChunk(
      uploadId,
      totalChunks,
      Buffer.from(encrypted),
      encrypted.byteLength
    );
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
        await writeNext(joined.subarray(0, maxChunkSize), false);
        const rest = joined.subarray(maxChunkSize);
        parts = rest.length ? [rest] : [];
        partsBytes = rest.length;
      }
    }
    chunkSize ??= chooseChunkSize(size, maxChunkSize);
    await writeNext(Buffer.concat(parts, partsBytes), true);
    await run("update uploads set total_chunks = ? where id = ?", [
      totalChunks,
      uploadId,
    ]);
  } catch (error) {
    await discardStaging({ uploadId });
    throw error;
  }

  return { uploadId, fileKey, size, chunkSize, totalChunks };
}

export async function discardStaging({ uploadId }) {
  await run("delete from uploads where id = ?", [uploadId]);
  await collectGarbage();
}

// Finishes a staged upload and posts its encrypted file message.
export async function publishStaged(vault, staged, { name, mime }, { io }) {
  const envelope = await vault.sealFile({
    name,
    size: staged.size,
    mime,
    uploadId: staged.uploadId,
    chunkSize: staged.chunkSize,
    totalChunks: staged.totalChunks,
    key: staged.fileKey,
  });
  await run(
    "update uploads set status = 'complete', updated_at = ? where id = ?",
    [Date.now(), staged.uploadId]
  );
  return addFileMessage(
    vault.roomId,
    {
      clientId: staged.uploadId,
      envelope,
      blobId: staged.uploadId,
      blobSize: staged.totalChunks * encryptedChunkBytes(staged.chunkSize),
    },
    { io }
  );
}

export async function storeFile(vault, source, metadata, context) {
  const staged = await encryptToStaging(vault.roomId, source);
  try {
    return await publishStaged(vault, staged, metadata, context);
  } catch (error) {
    await discardStaging(staged);
    throw error;
  }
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
  if (!(await isComplete(fileId, message.data.file.totalChunks))) {
    throw new HttpError(
      404,
      "FILE_NOT_FOUND",
      "This file is no longer available"
    );
  }
  return message.data;
}

// Decrypted chunks from `from` up to (not including) `to`.
async function* decryptedChunks(
  { file },
  { from = 0, to = file.totalChunks } = {}
) {
  const chunks = readChunks(file.uploadId, { from, to });
  try {
    yield* decryptStream(
      { read: () => chunks.next() },
      file,
      await importFileKey(file.key),
      { firstIndex: from, endIndex: to }
    );
  } finally {
    await chunks.return();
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
// `download` is set. Supports byte ranges (curl -C -, download managers).
export async function sendFile(
  vault,
  fileId,
  request,
  response,
  { download = false }
) {
  const data = await openFile(vault, fileId);
  const inlineType = download ? null : previewableImageMimeType(data.filename);
  const range = parseRange(request.headers.range, data.size);
  const start = range?.start ?? 0;
  const end = range?.end ?? data.size - 1;
  setRangeHeaders(response, range, data.size, {
    "Content-Type": inlineType || "application/octet-stream",
    "Content-Disposition": contentDisposition(
      data.filename,
      inlineType ? "inline" : "attachment"
    ),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  if (data.size === 0) {
    response.end();
    return;
  }
  const { chunkSize } = data.file;
  const from = Math.floor(start / chunkSize);
  const to = Math.floor(end / chunkSize) + 1;
  try {
    await pipeline(
      Readable.from(
        sliceRange(decryptedChunks(data, { from, to }), {
          offset: from * chunkSize,
          start,
          end,
        }),
        { objectMode: false }
      ),
      response
    );
  } catch (error) {
    // Headers are already sent; all that's left is to cut the response.
    if (error?.code !== "ERR_STREAM_PREMATURE_CLOSE") {
      console.error("file download failed", fileId, error?.message);
    }
    response.destroy();
  }
}

// Resumable command-line uploads. The size is declared up front, so every
// chunk's position and final flag are known; bytes arrive over any number
// of requests and are committed a whole chunk at a time. The file key is
// stored sealed with the session's message key, so each request needs the
// password to continue, and it is erased when the upload finishes.
const appending = new Set();

export async function startResumableUpload(vault, { name, size, mime }) {
  const chunkSize = chooseChunkSize(size, config.uploads.chunkSize);
  const totalChunks = Math.max(1, Math.ceil(size / chunkSize));
  if (totalChunks > MAX_CHUNKS) {
    throw new HttpError(413, "FILE_TOO_LARGE", "This file is too large");
  }
  const uploadId = crypto.randomUUID();
  const sealedMetadata = await sealMessage(vault.messageKey, vault.roomId, {
    type: "pending-file",
    uploadId,
    key: createFileKey(),
    name,
    size,
    mime,
  });
  await run(
    `insert into uploads (id, room_id, chunk_size, total_chunks, status, updated_at, sealed_metadata)
     values (?, ?, ?, ?, 'uploading', ?, ?)`,
    [uploadId, vault.roomId, chunkSize, totalChunks, Date.now(), sealedMetadata]
  );
  return { uploadId, offset: 0, size, chunkSize, totalChunks };
}

async function openResumable(vault, uploadId) {
  const upload = UPLOAD_ID_PATTERN.test(uploadId)
    ? await get("select * from uploads where id = ? and room_id = ?", [
        uploadId,
        vault.roomId,
      ])
    : null;
  if (!upload) {
    throw new HttpError(404, "UPLOAD_NOT_FOUND", "Upload was not found");
  }
  if (upload.status === "complete") {
    return {
      upload,
      completed: await findMessageByBlob(vault.roomId, uploadId),
    };
  }
  if (!upload.sealed_metadata) {
    throw new HttpError(
      409,
      "NOT_RESUMABLE",
      "This upload can't be resumed here"
    );
  }
  const metadata = await openMessage(
    vault.messageKey,
    vault.roomId,
    upload.sealed_metadata
  );
  if (metadata.type !== "pending-file" || metadata.uploadId !== uploadId) {
    throw new HttpError(
      409,
      "NOT_RESUMABLE",
      "This upload can't be resumed here"
    );
  }
  const stored = await storedChunkIndexes(uploadId);
  // Chunks are committed in order, so the offset is the first missing one.
  let committed = 0;
  const present = new Set(stored);
  while (present.has(committed)) committed += 1;
  return {
    upload,
    metadata,
    committed,
    offset: Math.min(metadata.size, committed * upload.chunk_size),
  };
}

export async function resumableStatus(vault, uploadId, origin) {
  const state = await openResumable(vault, uploadId);
  if (state.completed !== undefined) {
    return {
      uploadId,
      completed: true,
      messageId: state.completed?.id ?? null,
      url: fileUrlFor(origin, uploadId),
    };
  }
  return {
    uploadId,
    completed: false,
    offset: state.offset,
    size: state.metadata.size,
  };
}

const fileUrlFor = (origin, fileId) =>
  new URL(`/attachments/${encodeURIComponent(fileId)}`, origin).href;

// Appends bytes starting at `offset`, which must be where the upload stands.
// Returns the new offset, and the file message once the last byte arrives.
export async function appendToUpload(vault, uploadId, offset, source, { io }) {
  if (appending.has(uploadId)) {
    throw new HttpError(
      409,
      "UPLOAD_BUSY",
      "This upload is already receiving data"
    );
  }
  appending.add(uploadId);
  try {
    const state = await openResumable(vault, uploadId);
    if (state.completed !== undefined) {
      source.resume?.();
      return { offset: null, message: state.completed };
    }
    const { upload, metadata } = state;
    if (offset !== state.offset) {
      throw new HttpError(
        409,
        "OFFSET_MISMATCH",
        "Resume from the upload's current offset",
        {
          offset: state.offset,
        }
      );
    }
    const key = await importFileKey(metadata.key);
    const chunkSize = upload.chunk_size;
    let index = state.committed;
    let parts = [];
    let partsBytes = 0;
    const lengthOf = (chunkIndex) =>
      Math.max(0, Math.min(chunkSize, metadata.size - chunkIndex * chunkSize));
    const commit = async (bytes) => {
      const encrypted = await encryptChunk(key, bytes, {
        uploadId,
        index,
        final: index === upload.total_chunks - 1,
        chunkSize,
      });
      await writeChunk(
        uploadId,
        index,
        Buffer.from(encrypted),
        encrypted.byteLength
      );
      index += 1;
    };

    for await (const piece of source) {
      parts.push(piece);
      partsBytes += piece.length;
      while (index < upload.total_chunks && partsBytes >= lengthOf(index)) {
        const length = lengthOf(index);
        const joined = Buffer.concat(parts, partsBytes);
        await commit(joined.subarray(0, length));
        const rest = joined.subarray(length);
        parts = rest.length ? [rest] : [];
        partsBytes = rest.length;
      }
      if (index >= upload.total_chunks && partsBytes > 0) {
        throw new HttpError(
          413,
          "TOO_MUCH_DATA",
          "More data than the declared size"
        );
      }
    }
    // An empty file is a single empty chunk.
    if (metadata.size === 0 && index === 0) await commit(Buffer.alloc(0));
    await run("update uploads set updated_at = ? where id = ?", [
      Date.now(),
      uploadId,
    ]);

    if (index < upload.total_chunks) {
      return {
        offset: Math.min(metadata.size, index * chunkSize),
        message: null,
      };
    }
    const message = await publishStaged(
      vault,
      {
        uploadId,
        fileKey: metadata.key,
        size: metadata.size,
        chunkSize,
        totalChunks: upload.total_chunks,
      },
      { name: metadata.name, mime: metadata.mime },
      { io }
    );
    await run("update uploads set sealed_metadata = null where id = ?", [
      uploadId,
    ]);
    return { offset: metadata.size, message };
  } finally {
    appending.delete(uploadId);
  }
}
