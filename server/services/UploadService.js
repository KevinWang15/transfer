import crypto from "crypto";
import fs from "fs";
import path from "path";
import { Transform } from "stream";
import { pipeline } from "stream/promises";

import {
  encryptedChunkBytes,
  MAX_CHUNKS,
  MIN_CHUNK_BYTES,
  UPLOAD_ID_PATTERN,
} from "../../src/shared/protocol.js";
import config from "../config.js";
import { HttpError } from "../utils/httpError.js";
import {
  addFileMessage,
  assertClientId,
  assertEnvelope,
  findMessageByBlob,
} from "./MessageService.js";

const uploadRoot = config.paths.uploads;
const blobRoot = config.paths.blobs;
const STAGING_PREFIX = ".staging-";
const activeUploads = new Map();
const completions = new Map();

await ensureDirectories();

async function ensureDirectories() {
  await Promise.all([
    fs.promises.mkdir(uploadRoot, { recursive: true }),
    fs.promises.mkdir(blobRoot, { recursive: true }),
  ]);
}

function assertUploadId(uploadId) {
  if (typeof uploadId !== "string" || !UPLOAD_ID_PATTERN.test(uploadId)) {
    throw new HttpError(400, "INVALID_UPLOAD_ID", "Invalid upload ID");
  }
}

function uploadDirectory(uploadId) {
  assertUploadId(uploadId);
  return path.join(uploadRoot, uploadId);
}

function manifestPath(uploadId) {
  return path.join(uploadDirectory(uploadId), "manifest.json");
}

function partPath(uploadId, index) {
  return path.join(uploadDirectory(uploadId), `${index}.part`);
}

export function blobPath(blobId) {
  assertUploadId(blobId);
  return path.join(blobRoot, blobId);
}

// Files are assembled under a staging name, then renamed into place.
// Abandoned staging files are removed by the stale-upload sweep.
export function stagingPath(blobId) {
  assertUploadId(blobId);
  return path.join(blobRoot, `${STAGING_PREFIX}${blobId}`);
}

function maxChunkSize() {
  return Math.max(config.uploads.chunkSize, config.uploads.maxChunkSize);
}

function validateManifest({ uploadId, chunkSize, totalChunks }) {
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
}

async function withActiveUpload(uploadId, operation) {
  activeUploads.set(uploadId, (activeUploads.get(uploadId) || 0) + 1);
  try {
    return await operation();
  } finally {
    const remaining = activeUploads.get(uploadId) - 1;
    if (remaining > 0) activeUploads.set(uploadId, remaining);
    else activeUploads.delete(uploadId);
  }
}

async function writeJsonAtomic(destination, value) {
  const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(temporary, JSON.stringify(value), {
      flag: "wx",
    });
    await fs.promises.rename(temporary, destination);
  } finally {
    await fs.promises.unlink(temporary).catch(() => {});
  }
}

async function readManifest(roomId, uploadId) {
  let manifest;
  try {
    manifest = JSON.parse(
      await fs.promises.readFile(manifestPath(uploadId), "utf8")
    );
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) {
      throw new HttpError(404, "UPLOAD_NOT_FOUND", "Upload was not found");
    }
    throw error;
  }
  // Uploads from another session are indistinguishable from missing ones.
  if (manifest.roomId !== roomId) {
    throw new HttpError(404, "UPLOAD_NOT_FOUND", "Upload was not found");
  }
  return manifest;
}

async function touchUpload(uploadId) {
  const now = new Date();
  await fs.promises.utimes(uploadDirectory(uploadId), now, now);
}

async function listUploadedChunks(uploadId, manifest) {
  const expectedBytes = encryptedChunkBytes(manifest.chunkSize);
  const entries = await fs.promises.readdir(uploadDirectory(uploadId), {
    withFileTypes: true,
  });
  const uploaded = [];
  for (const entry of entries) {
    const match = /^(\d+)\.part$/.exec(entry.name);
    if (!entry.isFile() || !match) continue;
    const index = Number(match[1]);
    if (index >= manifest.totalChunks) continue;
    const stat = await fs.promises.stat(partPath(uploadId, index));
    if (stat.size === expectedBytes) uploaded.push(index);
  }
  return uploaded.sort((left, right) => left - right);
}

function encodeBitmap(indexes, totalChunks) {
  const bitmap = Buffer.alloc(Math.ceil(totalChunks / 8));
  for (const index of indexes) bitmap[index >> 3] |= 1 << (index & 7);
  return bitmap.toString("base64");
}

export async function initializeUpload(roomId, request) {
  const manifest = {
    roomId,
    uploadId: request?.uploadId,
    chunkSize: request?.chunkSize,
    totalChunks: request?.totalChunks,
  };
  validateManifest(manifest);
  const { uploadId } = manifest;

  return withActiveUpload(uploadId, async () => {
    const directory = uploadDirectory(uploadId);
    let created = false;
    try {
      await fs.promises.mkdir(directory);
      created = true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    if (created) {
      await writeJsonAtomic(manifestPath(uploadId), {
        ...manifest,
        status: "uploading",
        createdAt: Date.now(),
      });
    }

    const existing = await readManifest(roomId, uploadId).catch((error) => {
      // Another session owns this ID, or a crash left an empty directory.
      throw error.code === "UPLOAD_NOT_FOUND" && !created
        ? new HttpError(409, "UPLOAD_CONFLICT", "Upload ID is already in use")
        : error;
    });
    if (
      existing.chunkSize !== manifest.chunkSize ||
      existing.totalChunks !== manifest.totalChunks
    ) {
      throw new HttpError(
        409,
        "UPLOAD_CONFLICT",
        "Upload ID is already associated with another file"
      );
    }

    await touchUpload(uploadId);
    if (existing.status === "completed") {
      return {
        completed: true,
        message: await findMessageByBlob(roomId, uploadId),
      };
    }
    const uploaded = await listUploadedChunks(uploadId, existing);
    return {
      completed: false,
      uploaded: encodeBitmap(uploaded, existing.totalChunks),
    };
  });
}

function exactSize(expectedBytes) {
  let received = 0;
  return new Transform({
    transform(chunk, encoding, callback) {
      received += chunk.length;
      if (received > expectedBytes) {
        callback(
          new HttpError(413, "CHUNK_TOO_LARGE", "Encrypted chunk is too large")
        );
        return;
      }
      callback(null, chunk);
    },
    flush(callback) {
      callback(
        received === expectedBytes
          ? null
          : new HttpError(
              400,
              "INVALID_CHUNK_LENGTH",
              "Encrypted chunk has an unexpected size"
            )
      );
    },
  });
}

export async function storeChunk(roomId, uploadId, chunkIndex, request) {
  assertUploadId(uploadId);
  return withActiveUpload(uploadId, async () => {
    const manifest = await readManifest(roomId, uploadId);
    if (
      !Number.isSafeInteger(chunkIndex) ||
      chunkIndex < 0 ||
      chunkIndex >= manifest.totalChunks
    ) {
      throw new HttpError(400, "INVALID_CHUNK_INDEX", "Invalid chunk index");
    }
    if (manifest.status === "completed") {
      request.resume();
      return { stored: true, completed: true };
    }

    const expectedBytes = encryptedChunkBytes(manifest.chunkSize);
    const declared = Number(request.headers["content-length"]);
    if (Number.isFinite(declared) && declared !== expectedBytes) {
      throw new HttpError(
        400,
        "INVALID_CHUNK_LENGTH",
        "Encrypted chunk has an unexpected size"
      );
    }

    const incoming = path.join(
      uploadDirectory(uploadId),
      `.incoming-${chunkIndex}-${crypto.randomUUID()}`
    );
    try {
      await pipeline(
        request,
        exactSize(expectedBytes),
        fs.createWriteStream(incoming, { flags: "wx" })
      );
      await fs.promises.rename(incoming, partPath(uploadId, chunkIndex));
    } finally {
      await fs.promises.unlink(incoming).catch(() => {});
    }
    await touchUpload(uploadId);
    return { stored: true };
  });
}

async function* streamParts(uploadId, manifest) {
  for (let index = 0; index < manifest.totalChunks; index += 1) {
    yield* fs.createReadStream(partPath(uploadId, index));
  }
}

async function removeParts(uploadId) {
  const directory = uploadDirectory(uploadId);
  const entries = await fs.promises.readdir(directory);
  await Promise.all(
    entries
      .filter((entry) => entry !== "manifest.json")
      .map((entry) =>
        fs.promises.unlink(path.join(directory, entry)).catch(() => {})
      )
  );
}

async function performCompletion(roomId, uploadId, request, { io }) {
  return withActiveUpload(uploadId, async () => {
    const manifest = await readManifest(roomId, uploadId);
    if (manifest.status === "completed") {
      return { message: await findMessageByBlob(roomId, uploadId) };
    }

    const uploaded = await listUploadedChunks(uploadId, manifest);
    if (uploaded.length !== manifest.totalChunks) {
      throw new HttpError(409, "MISSING_CHUNKS", "Upload is not complete", {
        uploaded: encodeBitmap(uploaded, manifest.totalChunks),
      });
    }

    const blobSize =
      manifest.totalChunks * encryptedChunkBytes(manifest.chunkSize);
    const published = blobPath(uploadId);
    const staging = stagingPath(uploadId);
    let message;
    try {
      await pipeline(
        streamParts(uploadId, manifest),
        fs.createWriteStream(staging, { flags: "w" })
      );
      const stat = await fs.promises.stat(staging);
      if (stat.size !== blobSize) {
        throw new Error("Assembled upload has an unexpected size");
      }
      await fs.promises.rename(staging, published);
      message = await addFileMessage(
        roomId,
        {
          clientId: request.clientId,
          envelope: request.envelope,
          blobId: uploadId,
          blobSize,
        },
        { io }
      );
    } catch (error) {
      await fs.promises.unlink(staging).catch(() => {});
      if (!(await findMessageByBlob(roomId, uploadId))) {
        await fs.promises.unlink(published).catch(() => {});
      }
      throw error;
    }

    await writeJsonAtomic(manifestPath(uploadId), {
      ...manifest,
      status: "completed",
      completedAt: Date.now(),
    });
    await removeParts(uploadId);
    await touchUpload(uploadId);
    return { message };
  });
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

export async function sendBlob(roomId, blobId, response) {
  assertUploadId(blobId);
  const message = await findMessageByBlob(roomId, blobId);
  if (!message) {
    throw new HttpError(404, "FILE_NOT_FOUND", "File was not found");
  }
  await new Promise((resolve, reject) => {
    response.sendFile(
      blobPath(blobId),
      {
        headers: {
          "Content-Type": "application/octet-stream",
          "Cache-Control": "private, max-age=3600",
          "X-Content-Type-Options": "nosniff",
        },
        lastModified: false,
      },
      (error) => {
        if (!error) resolve();
        else if (error.code === "ENOENT" || error.status === 404)
          reject(new HttpError(404, "FILE_NOT_FOUND", "File was not found"));
        else reject(error);
      }
    );
  });
}

async function cleanupStaleUploads(now = Date.now()) {
  await ensureDirectories();
  const cutoff = now - config.uploads.staleTtl * 1000;
  let removedUploads = 0;
  let removedStagingFiles = 0;

  for (const entry of await fs.promises.readdir(uploadRoot, {
    withFileTypes: true,
  })) {
    if (!entry.isDirectory() || activeUploads.has(entry.name)) continue;
    const directory = path.join(uploadRoot, entry.name);
    const stat = await fs.promises.stat(directory);
    if (stat.mtimeMs < cutoff) {
      await fs.promises.rm(directory, { recursive: true, force: true });
      removedUploads += 1;
    }
  }

  for (const entry of await fs.promises.readdir(blobRoot, {
    withFileTypes: true,
  })) {
    if (!entry.isFile() || !entry.name.startsWith(STAGING_PREFIX)) continue;
    const uploadId = entry.name.slice(STAGING_PREFIX.length);
    const file = path.join(blobRoot, entry.name);
    const stat = await fs.promises.stat(file);
    if (stat.mtimeMs < cutoff && !activeUploads.has(uploadId)) {
      await fs.promises.unlink(file);
      removedStagingFiles += 1;
    }
  }
  return { removedUploads, removedStagingFiles };
}

export function startPeriodicUploadCleanup() {
  let cleaning = false;
  const cleanup = async () => {
    if (cleaning) return;
    cleaning = true;
    try {
      await cleanupStaleUploads();
    } catch (error) {
      console.error("failed to clean stale uploads", error);
    } finally {
      cleaning = false;
    }
  };
  void cleanup();
  const timer = setInterval(cleanup, config.uploads.cleanupInterval * 1000);
  timer.unref();
  return timer;
}
