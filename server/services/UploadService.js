// Resumable browser uploads. The browser encrypts a file into fixed-size
// chunks and sends them in any order, in parallel; the server stores each
// chunk as it arrives (see storage/) and never merges them.
import { Readable } from "stream";
import { pipeline } from "stream/promises";

import {
  encryptedChunkBytes,
  MAX_CHUNKS,
  MIN_CHUNK_BYTES,
  UPLOAD_ID_PATTERN,
} from "../../src/shared/protocol.js";
import config from "../config.js";
import { get, run } from "../database.js";
import {
  collectGarbage,
  isComplete,
  readChunks,
  storedChunkIndexes,
  writeChunk,
} from "../storage/index.js";
import { HttpError } from "../utils/httpError.js";
import { parseRange, setRangeHeaders, sliceRange } from "../utils/range.js";
import {
  addFileMessage,
  assertClientId,
  assertEnvelope,
  findMessageByBlob,
} from "./MessageService.js";

const completions = new Map();

function assertUploadId(uploadId) {
  if (typeof uploadId !== "string" || !UPLOAD_ID_PATTERN.test(uploadId)) {
    throw new HttpError(400, "INVALID_UPLOAD_ID", "Invalid upload ID");
  }
}

function maxChunkSize() {
  return Math.max(config.uploads.chunkSize, config.uploads.maxChunkSize);
}

function encodeBitmap(indexes, totalChunks) {
  const bitmap = Buffer.alloc(Math.ceil(totalChunks / 8));
  for (const index of indexes) {
    if (index < totalChunks) bitmap[index >> 3] |= 1 << (index & 7);
  }
  return bitmap.toString("base64");
}

// Uploads from another session are indistinguishable from missing ones.
async function findUpload(roomId, uploadId) {
  const upload = await get("select * from uploads where id = ?", [uploadId]);
  if (!upload || upload.room_id !== roomId) {
    throw new HttpError(404, "UPLOAD_NOT_FOUND", "Upload was not found");
  }
  return upload;
}

function touch(uploadId) {
  return run("update uploads set updated_at = ? where id = ?", [
    Date.now(),
    uploadId,
  ]);
}

export async function initializeUpload(roomId, request) {
  const { uploadId, chunkSize, totalChunks } = request || {};
  assertUploadId(uploadId);
  if (
    !Number.isSafeInteger(chunkSize) ||
    chunkSize < MIN_CHUNK_BYTES ||
    chunkSize > maxChunkSize()
  ) {
    throw new HttpError(400, "INVALID_CHUNK_SIZE", "Invalid chunk size");
  }
  if (
    !Number.isSafeInteger(totalChunks) ||
    totalChunks < 1 ||
    totalChunks > MAX_CHUNKS
  ) {
    throw new HttpError(400, "INVALID_CHUNK_COUNT", "Invalid chunk count");
  }

  await run(
    `insert or ignore into uploads (id, room_id, chunk_size, total_chunks, status, updated_at)
     values (?, ?, ?, ?, 'uploading', ?)`,
    [uploadId, roomId, chunkSize, totalChunks, Date.now()]
  );
  const upload = await get("select * from uploads where id = ?", [uploadId]);
  if (
    upload.room_id !== roomId ||
    upload.chunk_size !== chunkSize ||
    upload.total_chunks !== totalChunks
  ) {
    throw new HttpError(
      409,
      "UPLOAD_CONFLICT",
      "Upload ID is already associated with another file"
    );
  }
  await touch(uploadId);
  const message = await findMessageByBlob(roomId, uploadId);
  if (upload.status === "complete" && message) {
    return { completed: true, message };
  }
  return {
    completed: false,
    uploaded: encodeBitmap(await storedChunkIndexes(uploadId), totalChunks),
  };
}

export async function storeChunk(roomId, uploadId, chunkIndex, request) {
  assertUploadId(uploadId);
  const upload = await findUpload(roomId, uploadId);
  if (
    !Number.isSafeInteger(chunkIndex) ||
    chunkIndex < 0 ||
    chunkIndex >= upload.total_chunks
  ) {
    throw new HttpError(400, "INVALID_CHUNK_INDEX", "Invalid chunk index");
  }
  if (upload.status === "complete") {
    request.resume();
    return { stored: true, completed: true };
  }
  const expectedBytes = encryptedChunkBytes(upload.chunk_size);
  const declared = Number(request.headers["content-length"]);
  if (Number.isFinite(declared) && declared !== expectedBytes) {
    throw new HttpError(
      400,
      "INVALID_CHUNK_LENGTH",
      "Encrypted chunk has an unexpected size"
    );
  }
  await writeChunk(uploadId, chunkIndex, request, expectedBytes);
  await touch(uploadId);
  return { stored: true };
}

async function performCompletion(roomId, uploadId, request, { io }) {
  const upload = await findUpload(roomId, uploadId);
  if (!(await isComplete(uploadId, upload.total_chunks))) {
    throw new HttpError(409, "MISSING_CHUNKS", "Upload is not complete", {
      uploaded: encodeBitmap(
        await storedChunkIndexes(uploadId),
        upload.total_chunks
      ),
    });
  }
  await run(
    "update uploads set status = 'complete', updated_at = ? where id = ?",
    [Date.now(), uploadId]
  );
  // Idempotent: a retried completion returns the message already stored.
  const message = await addFileMessage(
    roomId,
    {
      clientId: request.clientId,
      envelope: request.envelope,
      blobId: uploadId,
      blobSize: upload.total_chunks * encryptedChunkBytes(upload.chunk_size),
    },
    { io }
  );
  return { message };
}

export function completeUpload(roomId, uploadId, request, context) {
  assertUploadId(uploadId);
  assertClientId(request?.clientId);
  assertEnvelope(request?.envelope);
  // Concurrent retries of one completion share a single attempt.
  const key = `${roomId}/${uploadId}`;
  if (!completions.has(key)) {
    completions.set(
      key,
      performCompletion(roomId, uploadId, request, context).finally(() =>
        completions.delete(key)
      )
    );
  }
  return completions.get(key);
}

// Streams a file's encrypted chunks, in order, to the browser. Supports
// byte ranges, so an interrupted download continues where it stopped.
export async function sendBlob(roomId, blobId, request, response) {
  assertUploadId(blobId);
  const message = await findMessageByBlob(roomId, blobId);
  const upload = message && (await findUpload(roomId, blobId));
  if (!upload || !(await isComplete(blobId, upload.total_chunks))) {
    throw new HttpError(
      404,
      "FILE_NOT_FOUND",
      "This file is no longer available"
    );
  }
  const size = message.blob.size;
  const chunkBytes = encryptedChunkBytes(upload.chunk_size);
  const range = parseRange(request.headers.range, size);
  const start = range?.start ?? 0;
  const end = range?.end ?? size - 1;
  setRangeHeaders(response, range, size, {
    "Content-Type": "application/octet-stream",
    "Cache-Control": "private, max-age=3600",
    "X-Content-Type-Options": "nosniff",
  });
  const from = Math.floor(start / chunkBytes);
  const chunks = readChunks(blobId, {
    from,
    to: Math.floor(end / chunkBytes) + 1,
  });
  try {
    await pipeline(
      Readable.from(
        sliceRange(chunks, { offset: from * chunkBytes, start, end }),
        {
          objectMode: false,
        }
      ),
      response
    );
  } catch (error) {
    // Headers are already sent; all that's left is to cut the response.
    if (error?.code !== "ERR_STREAM_PREMATURE_CLOSE") {
      console.error("file download failed", blobId, error?.message);
    }
    response.destroy();
  }
}

// Removes uploads abandoned for longer than UPLOAD_STALE_TTL_SECONDS, and
// finished ones whose message never got stored. Their chunks follow through
// the storage cleanup queues.
async function cleanupStaleUploads(now = Date.now()) {
  const cutoff = now - config.uploads.staleTtl * 1000;
  const { changes } = await run(
    `delete from uploads
      where updated_at < ?
        and (status = 'uploading'
             or id not in (select blob_id from messages where blob_id is not null))`,
    [cutoff]
  );
  if (changes) await collectGarbage();
  return changes;
}

export function startPeriodicUploadCleanup() {
  let cleaning = false;
  const cleanup = async () => {
    if (cleaning) return;
    cleaning = true;
    try {
      await cleanupStaleUploads();
    } catch (error) {
      console.error("failed to clean stale uploads", error?.stack || error);
    } finally {
      cleaning = false;
    }
  };
  void cleanup();
  const timer = setInterval(cleanup, config.uploads.cleanupInterval * 1000);
  timer.unref();
  return timer;
}
