import ApiClient from "../apiclient/apiClient.js";
import {
  chooseChunkSize,
  createFileKey,
  encryptChunk,
  importFileKey,
  plaintextChunkLength,
  totalChunksFor,
} from "../crypto/fileCrypto.js";
import { UploadProgressTracker } from "../utils/uploadProgress.js";

const MAX_ATTEMPTS = 5;
const RESUME_PREFIX = "transfer.upload.";

function resumeKey(sessionId, file, name) {
  const descriptor = JSON.stringify([
    sessionId,
    name,
    file.size,
    file.lastModified,
  ]);
  let hash = 2166136261;
  for (let index = 0; index < descriptor.length; index += 1) {
    hash ^= descriptor.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `${RESUME_PREFIX}${(hash >>> 0).toString(16)}`;
}

function loadResume(key) {
  try {
    return JSON.parse(window.localStorage.getItem(key) || "null");
  } catch {
    return null;
  }
}

function saveResume(key, value) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Without storage, an interrupted upload restarts from the beginning.
  }
}

function clearResume(key) {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Nothing else to do.
  }
}

function newResumeRecord(file, { name, sessionId, chunkSize }) {
  return {
    uploadId: crypto.randomUUID(),
    sessionId,
    name,
    size: file.size,
    lastModified: file.lastModified,
    chunkSize,
    totalChunks: totalChunksFor(file.size, chunkSize),
    key: createFileKey(),
  };
}

function usableResumeRecord(record, file, { name, sessionId }) {
  return Boolean(
    record &&
      record.sessionId === sessionId &&
      record.name === name &&
      record.size === file.size &&
      record.lastModified === file.lastModified &&
      typeof record.uploadId === "string" &&
      typeof record.key === "string" &&
      Number.isSafeInteger(record.chunkSize) &&
      record.totalChunks === totalChunksFor(file.size, record.chunkSize)
  );
}

function retryable(error) {
  return (
    !error.status ||
    error.status === 408 ||
    error.status === 425 ||
    error.status === 429 ||
    error.status >= 500
  );
}

const wait = (milliseconds) =>
  new Promise((resolve) => window.setTimeout(resolve, milliseconds));

async function withRetry(operation) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!retryable(error) || attempt >= MAX_ATTEMPTS - 1) throw error;
      await wait(Math.min(8000, 500 * 2 ** attempt) + Math.random() * 250);
    }
  }
}

function decodeBitmap(encoded, totalChunks) {
  const uploaded = new Set();
  if (!encoded) return uploaded;
  const binary = atob(encoded);
  for (let index = 0; index < totalChunks; index += 1) {
    if (binary.charCodeAt(index >> 3) & (1 << (index & 7))) uploaded.add(index);
  }
  return uploaded;
}

export async function uploadFile(vault, file, { name, onProgress }) {
  const progress = new UploadProgressTracker(file.size, onProgress);
  progress.preparing();
  const { roomId, sessionId, token } = vault;

  try {
    const config = await ApiClient.getConfig();
    const chunkSize = chooseChunkSize(file.size, config.uploads.chunkSize);
    const concurrency = Math.max(1, Math.min(8, config.uploads.concurrency));
    const storageKey = resumeKey(sessionId, file, name);

    let record = loadResume(storageKey);
    if (!usableResumeRecord(record, file, { name, sessionId })) {
      record = newResumeRecord(file, { name, sessionId, chunkSize });
      saveResume(storageKey, record);
    }

    const initialize = () =>
      withRetry(() =>
        ApiClient.initializeUpload(roomId, token, {
          uploadId: record.uploadId,
          chunkSize: record.chunkSize,
          totalChunks: record.totalChunks,
        })
      );
    let state;
    try {
      state = await initialize();
    } catch (error) {
      if (!["UPLOAD_CONFLICT", "INVALID_CHUNK_SIZE"].includes(error.code)) {
        throw error;
      }
      record = newResumeRecord(file, { name, sessionId, chunkSize });
      saveResume(storageKey, record);
      state = await initialize();
    }
    if (state.completed) {
      clearResume(storageKey);
      progress.complete();
      return state.message;
    }

    const key = await importFileKey(record.key);
    const chunk = (index) => ({
      uploadId: record.uploadId,
      index,
      final: index === record.totalChunks - 1,
      chunkSize: record.chunkSize,
      size: file.size,
    });

    const uploaded = decodeBitmap(state.uploaded, record.totalChunks);
    const pending = [];
    let confirmedBytes = 0;
    for (let index = 0; index < record.totalChunks; index += 1) {
      const bytes = plaintextChunkLength(file.size, record.chunkSize, index);
      if (uploaded.has(index)) confirmedBytes += bytes;
      else pending.push(index);
    }

    const inFlight = new Map();
    let transmittedBytes = 0;
    const report = () => {
      let partial = 0;
      inFlight.forEach((value) => {
        partial += value;
      });
      progress.update(confirmedBytes, partial, transmittedBytes);
    };
    progress.start(confirmedBytes);

    const trackChunk = (index, bytes) => {
      let attemptBytes = 0;
      return {
        reset() {
          attemptBytes = 0;
          inFlight.set(index, 0);
        },
        onProgress(fraction) {
          const sent = bytes * fraction;
          transmittedBytes += Math.max(0, sent - attemptBytes);
          attemptBytes = sent;
          inFlight.set(index, Math.max(inFlight.get(index) || 0, sent));
          report();
        },
      };
    };

    let next = 0;
    let stopped = false;
    const worker = async () => {
      try {
        while (!stopped && next < pending.length) {
          const index = pending[next];
          next += 1;
          const start = index * record.chunkSize;
          const bytes = plaintextChunkLength(
            file.size,
            record.chunkSize,
            index
          );
          const plaintext = await file
            .slice(start, start + bytes)
            .arrayBuffer();
          const body = await encryptChunk(key, plaintext, chunk(index));
          const tracker = trackChunk(index, bytes);
          await withRetry(() => {
            tracker.reset();
            return ApiClient.putChunk(roomId, token, {
              uploadId: record.uploadId,
              index,
              body,
              onProgress: tracker.onProgress,
            });
          });
          inFlight.delete(index);
          confirmedBytes += bytes;
          report();
        }
      } catch (error) {
        stopped = true;
        throw error;
      }
    };

    const results = await Promise.allSettled(
      Array.from({ length: Math.min(concurrency, pending.length) }, worker)
    );
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;

    progress.finalizing();
    const envelope = await vault.sealFile({
      name,
      size: file.size,
      mime: file.type,
      uploadId: record.uploadId,
      chunkSize: record.chunkSize,
      totalChunks: record.totalChunks,
      key: record.key,
    });
    const result = await withRetry(() =>
      ApiClient.completeUpload(roomId, token, record.uploadId, {
        clientId: record.uploadId,
        envelope,
      })
    );
    clearResume(storageKey);
    progress.complete();
    return result.message;
  } catch (error) {
    progress.failed();
    throw error;
  }
}
