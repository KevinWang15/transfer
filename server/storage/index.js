// File storage. Every file is kept as its encrypted chunks (never merged);
// a download streams them in order.
//
// Local storage: chunks live in DATA_DIR/chunks and nowhere else.
//
// S3 storage: S3 is the durable copy and DATA_DIR is a bounded scratch
// space (LOCAL_DISK_LIMIT_BYTES, including the database):
// - New chunks are written locally. Chunks of finished files are copied to
//   S3 in batches every S3_SYNC_INTERVAL_SECONDS, followed by a database
//   snapshot, so at most one interval of work is lost if the disk fails.
//   Files deleted before then never reach S3.
// - When local space runs low, chunks already in S3 are evicted (least
//   recently used first), and unsynced chunks, including those of uploads
//   still in progress, are copied early so they can be evicted too.
// - Reads use the local copy when there is one, and otherwise fetch from S3,
//   caching the chunk if there is room.
// - Deleted and expired files are queued by database triggers; their S3
//   objects are removed in batches each sync, and a daily sweep removes any
//   object under the prefix that the database doesn't reference.
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { Readable, Transform } from "stream";
import { pipeline } from "stream/promises";

import { UPLOAD_ID_PATTERN } from "../../src/shared/protocol.js";
import config from "../config.js";
import { all, changesSoFar, get, run } from "../database.js";
import { HttpError } from "../utils/httpError.js";
import { snapshotCopyPath, uploadSnapshot } from "./backup.js";
import { getRemote } from "./s3Remote.js";

const remote = getRemote();
const diskLimit = remote ? config.storage.localDiskLimit : Infinity;
// Above the high-water mark, space is freed until usage is under the low one.
const HIGH_WATER = 0.9;
const LOW_WATER = 0.75;
const SPACE_WAIT_MS = 30 * 1000;
// Downloads fetch this many chunks ahead, hiding S3 latency.
const READ_AHEAD_CHUNKS = 3;
// Reads of up to this many chunks (previews, small files) are kept on local
// disk afterwards; larger ones would only push other files out of the cache.
const CACHED_READ_CHUNKS = 4;

const lastUsed = new Map();
let chunkBytes = 0;
let reservedBytes = 0;
let databaseBytes = 0;
const waitingForSpace = new Set();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const chunkName = (uploadId, index) => `${uploadId}/${index}`;

function assertUploadId(uploadId) {
  if (typeof uploadId !== "string" || !UPLOAD_ID_PATTERN.test(uploadId)) {
    throw new HttpError(400, "INVALID_UPLOAD_ID", "Invalid upload ID");
  }
}

function chunkDirectory(uploadId) {
  assertUploadId(uploadId);
  return path.join(config.paths.chunks, uploadId);
}

function chunkPath(uploadId, index) {
  return path.join(chunkDirectory(uploadId), String(index));
}

async function sizeOf(file) {
  try {
    return (await fs.promises.stat(file)).size;
  } catch {
    return 0;
  }
}

// The write-ahead log grows between measurements (up to about 1 MiB with the
// settings in database.js), so budget for it rather than for its current size.
const LOG_HEADROOM_BYTES = 2 * 1024 * 1024;

async function measureDatabase() {
  const base = config.paths.database;
  const [main, log, shared] = await Promise.all(
    [base, `${base}-wal`, `${base}-shm`].map(sizeOf)
  );
  databaseBytes = main + Math.max(log + shared, LOG_HEADROOM_BYTES);
}

// Local disk usage: chunks, writes in progress, and the database files.
const currentUsage = () => chunkBytes + reservedBytes + databaseBytes;
async function usage() {
  await measureDatabase();
  return currentUsage();
}

// Removes chunks that are also in S3 from the local disk, least recently
// used first, until usage is at most `target`.
async function evict(target) {
  if (!remote || (await usage()) <= target) return;
  const candidates = await all(
    "select upload_id, idx, size from chunks where local = 1 and remote = 1"
  );
  candidates.sort(
    (left, right) =>
      (lastUsed.get(chunkName(left.upload_id, left.idx)) || 0) -
      (lastUsed.get(chunkName(right.upload_id, right.idx)) || 0)
  );
  for (const chunk of candidates) {
    if ((await usage()) <= target) break;
    const { changes } = await run(
      "update chunks set local = 0 where upload_id = ? and idx = ? and local = 1 and remote = 1",
      [chunk.upload_id, chunk.idx]
    );
    if (!changes) continue;
    await fs.promises
      .unlink(chunkPath(chunk.upload_id, chunk.idx))
      .catch(() => {});
    chunkBytes -= chunk.size;
    lastUsed.delete(chunkName(chunk.upload_id, chunk.idx));
  }
}

// Copies local-only chunks to S3. With `finishedOnly`, only chunks of
// finished files (the ones that matter for recovery); otherwise also those
// of uploads in progress, to make them evictable.
async function copyToS3({ finishedOnly, stopWhen = async () => false }) {
  const pending = await all(
    `select chunks.upload_id, chunks.idx, chunks.size
       from chunks join uploads on uploads.id = chunks.upload_id
      where chunks.remote = 0 and chunks.local = 1
        ${finishedOnly ? "and uploads.status = 'complete'" : ""}
      order by uploads.status = 'complete' desc, uploads.updated_at asc, chunks.idx asc`
  );
  let copied = 0;
  let next = 0;
  const worker = async () => {
    for (;;) {
      if (await stopWhen()) return;
      // Claim the next chunk only after the await, so workers never share one.
      if (next >= pending.length) return;
      const chunk = pending[next];
      next += 1;
      try {
        await remote.putChunk(
          chunk.upload_id,
          chunk.idx,
          chunkPath(chunk.upload_id, chunk.idx),
          chunk.size
        );
      } catch (error) {
        if (error.code === "ENOENT") continue; // Deleted meanwhile.
        throw error;
      }
      // If the chunk was deleted meanwhile, nothing references the object;
      // the next sweep removes it.
      const { changes } = await run(
        "update chunks set remote = 1 where upload_id = ? and idx = ? and remote = 0",
        [chunk.upload_id, chunk.idx]
      );
      copied += changes;
    }
  };
  await Promise.all(
    Array.from({ length: config.storage.s3.maxConcurrency }, worker)
  );
  return copied;
}

// Frees local space under pressure. One run at a time.
let relieving = null;
function relievePressure() {
  if (!remote || relieving) return relieving;
  relieving = (async () => {
    try {
      const high = diskLimit * HIGH_WATER;
      const low = diskLimit * LOW_WATER;
      const needsSpace = async () =>
        waitingForSpace.size > 0 || (await usage()) > high;
      if (!(await needsSpace())) return;
      await evict(low);
      if (await needsSpace()) {
        await copyToS3({
          finishedOnly: false,
          stopWhen: async () => {
            await evict(low);
            return !(await needsSpace());
          },
        });
        await evict(low);
      }
    } catch (error) {
      console.error("freeing local storage failed", error?.stack || error);
    } finally {
      relieving = null;
    }
  })();
  return relieving;
}

// Reserves local space for a write, freeing space if needed. Waits up to
// 30 seconds for chunks to reach S3 before reporting that storage is busy.
async function reserve(bytes) {
  const deadline = Date.now() + SPACE_WAIT_MS;
  const waiter = {};
  try {
    for (;;) {
      await measureDatabase();
      // Check and reserve in one synchronous step, so concurrent writers
      // can't all pass the check before any of them reserves.
      if (currentUsage() + bytes <= diskLimit) {
        reservedBytes += bytes;
        let released = false;
        return () => {
          if (!released) reservedBytes -= bytes;
          released = true;
        };
      }
      if (!remote || Date.now() > deadline) {
        throw new HttpError(
          remote ? 503 : 507,
          "STORAGE_FULL",
          remote
            ? "The server is short on local space. Try again shortly."
            : "The server is out of storage space.",
          remote ? { retryAfter: 10 } : undefined
        );
      }
      waitingForSpace.add(waiter);
      await evict(diskLimit - bytes);
      if ((await usage()) + bytes > diskLimit) {
        relievePressure();
        await sleep(250);
      }
    }
  } finally {
    waitingForSpace.delete(waiter);
  }
}

// Writes of the same chunk (a retried request, say) finish one at a time, so
// the space accounting sees each replacement.
const chunkLocks = new Map();
function withChunkLock(name, task) {
  const previous = chunkLocks.get(name) || Promise.resolve();
  const result = previous.then(task);
  const tail = result.catch(() => {});
  chunkLocks.set(name, tail);
  tail.then(() => {
    if (chunkLocks.get(name) === tail) chunkLocks.delete(name);
  });
  return result;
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

// Stores one encrypted chunk from a stream or Buffer of exactly `bytes`.
export async function writeChunk(uploadId, index, source, bytes) {
  const directory = chunkDirectory(uploadId);
  const release = await reserve(bytes);
  const incoming = path.join(
    directory,
    `.incoming-${index}-${crypto.randomUUID()}`
  );
  try {
    await fs.promises.mkdir(directory, { recursive: true });
    await pipeline(
      Buffer.isBuffer(source) ? Readable.from([source]) : source,
      exactSize(bytes),
      fs.createWriteStream(incoming, { flags: "wx" })
    );
    await withChunkLock(chunkName(uploadId, index), async () => {
      const previous = await get(
        "select size, local from chunks where upload_id = ? and idx = ?",
        [uploadId, index]
      );
      await fs.promises.rename(incoming, chunkPath(uploadId, index));
      chunkBytes += bytes - (previous?.local ? previous.size : 0);
      release();
      try {
        await run(
          `insert into chunks (upload_id, idx, size, local, remote) values (?, ?, ?, 1, 0)
           on conflict (upload_id, idx) do update set size = excluded.size, local = 1, remote = 0`,
          [uploadId, index, bytes]
        );
      } catch (error) {
        // The upload was deleted while this chunk arrived.
        await fs.promises.unlink(chunkPath(uploadId, index)).catch(() => {});
        chunkBytes -= bytes;
        if (error.code === "SQLITE_CONSTRAINT") {
          throw new HttpError(404, "UPLOAD_NOT_FOUND", "Upload was not found");
        }
        throw error;
      }
      lastUsed.set(chunkName(uploadId, index), Date.now());
    });
  } finally {
    release();
    await fs.promises.unlink(incoming).catch(() => {});
  }
  if ((await usage()) > diskLimit * HIGH_WATER) relievePressure();
}

export async function storedChunkIndexes(uploadId) {
  const rows = await all(
    "select idx from chunks where upload_id = ? and (local = 1 or remote = 1)",
    [uploadId]
  );
  return rows.map((row) => row.idx);
}

// Whether every chunk of a file can still be read.
export async function isComplete(uploadId, totalChunks) {
  const { count } = await get(
    "select count(*) as count from chunks where upload_id = ? and (local = 1 or remote = 1)",
    [uploadId]
  );
  return count === totalChunks;
}

async function readChunk(uploadId, index, { cache }) {
  const chunk = await get(
    "select size, local, remote from chunks where upload_id = ? and idx = ?",
    [uploadId, index]
  );
  if (chunk?.local) {
    try {
      const bytes = await fs.promises.readFile(chunkPath(uploadId, index));
      lastUsed.set(chunkName(uploadId, index), Date.now());
      return bytes;
    } catch (error) {
      if (error.code !== "ENOENT" || !chunk.remote) throw error;
    }
  }
  if (!chunk?.remote) {
    throw new HttpError(
      404,
      "FILE_NOT_FOUND",
      "This file is no longer available"
    );
  }
  const bytes = await remote.getChunk(uploadId, index);
  // Keep a local copy for the next read if that needs no eviction.
  if (cache && (await usage()) + bytes.length <= diskLimit * HIGH_WATER) {
    try {
      const directory = chunkDirectory(uploadId);
      await fs.promises.mkdir(directory, { recursive: true });
      const incoming = path.join(
        directory,
        `.incoming-${index}-${crypto.randomUUID()}`
      );
      await fs.promises.writeFile(incoming, bytes, { flag: "wx" });
      const { changes } = await run(
        "update chunks set local = 1 where upload_id = ? and idx = ? and local = 0",
        [uploadId, index]
      );
      if (changes) {
        await fs.promises.rename(incoming, chunkPath(uploadId, index));
        chunkBytes += bytes.length;
        lastUsed.set(chunkName(uploadId, index), Date.now());
      } else {
        await fs.promises.unlink(incoming);
      }
    } catch (error) {
      console.error("caching a chunk failed", error?.stack || error);
    }
  }
  return bytes;
}

// Yields a file's encrypted chunks in order, from chunk `from` up to (but
// not including) chunk `to`, reading a few chunks ahead.
export async function* readChunks(uploadId, { from = 0, to }) {
  const cache = to - from <= CACHED_READ_CHUNKS;
  const ahead = [];
  let next = from;
  const fetchNext = () => {
    const read = readChunk(uploadId, next, { cache });
    read.catch(() => {}); // Rejections surface when awaited below.
    ahead.push(read);
    next += 1;
  };
  while (ahead.length < READ_AHEAD_CHUNKS && next < to) fetchNext();
  while (ahead.length) {
    const bytes = await ahead.shift();
    if (next < to) fetchNext();
    yield bytes;
  }
}

// Removes local files of deleted uploads.
let collecting = null;
export function collectGarbage() {
  collecting ??= (async () => {
    try {
      const rows = await all("select upload_id from local_garbage limit 500");
      for (const { upload_id: uploadId } of rows) {
        const directory = chunkDirectory(uploadId);
        let freed = 0;
        try {
          for (const entry of await fs.promises.readdir(directory)) {
            if (!entry.startsWith(".")) {
              freed += await sizeOf(path.join(directory, entry));
              lastUsed.delete(chunkName(uploadId, entry));
            }
          }
          await fs.promises.rm(directory, { recursive: true, force: true });
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        chunkBytes -= freed;
        await run("delete from local_garbage where upload_id = ?", [uploadId]);
      }
      if (rows.length === 500) setImmediate(collectGarbage);
    } catch (error) {
      console.error("removing deleted files failed", error?.stack || error);
    } finally {
      collecting = null;
    }
  })();
  return collecting;
}

async function deleteRemoteGarbage() {
  for (;;) {
    const rows = await all("select key from remote_garbage limit 1000");
    if (!rows.length) return;
    const gone = await remote.deleteChunks(rows.map((row) => row.key));
    for (const name of gone) {
      await run("delete from remote_garbage where key = ?", [name]);
    }
    if (gone.length < rows.length) return; // Retry the rest next sync.
  }
}

let lastSnapshotChanges = -1;
async function snapshotIfChanged() {
  const changes = changesSoFar();
  if (changes === lastSnapshotChanges) return;
  const copy = snapshotCopyPath(config.paths.temp);
  // Room for the copy and its compressed form.
  await usage();
  const release = await reserve(2 * databaseBytes);
  try {
    await run("vacuum into ?", [copy]);
    const size = await uploadSnapshot(copy);
    lastSnapshotChanges = changes;
    return size;
  } finally {
    release();
    await fs.promises.unlink(copy).catch(() => {});
  }
}

// One sync: finished files to S3, deletions, then a database snapshot that
// matches what S3 now holds.
let syncing = null;
export function sync() {
  if (!remote) return Promise.resolve();
  syncing ??= (async () => {
    try {
      await copyToS3({ finishedOnly: true });
      await deleteRemoteGarbage();
      await snapshotIfChanged();
    } finally {
      syncing = null;
    }
  })();
  return syncing;
}

// Removes S3 objects under the prefix that the database doesn't reference,
// such as uploads interrupted by a crash or newer than a restored snapshot.
// Recent objects are skipped so an in-flight copy isn't mistaken for one.
export async function sweepRemote({
  graceMs = 2 * config.storage.s3.syncInterval * 1000,
} = {}) {
  if (!remote) return 0;
  const cutoff = Date.now() - graceMs;
  const orphans = [];
  for await (const object of remote.listChunks()) {
    if (object.lastModified?.getTime() > cutoff) continue;
    const chunk = await get(
      "select remote from chunks where upload_id = ? and idx = ?",
      [object.uploadId, object.index]
    );
    if (!chunk?.remote) orphans.push(object.name);
  }
  if (orphans.length) await remote.deleteChunks(orphans);
  return orphans.length;
}

// Matches the local disk to the database after a restart or a restore.
async function reconcileLocal() {
  await fs.promises.mkdir(config.paths.chunks, { recursive: true });
  await fs.promises.rm(config.paths.temp, { recursive: true, force: true });
  await fs.promises.mkdir(config.paths.temp, { recursive: true });

  const local = new Map();
  for (const row of await all(
    "select upload_id, idx, size, remote from chunks where local = 1"
  )) {
    local.set(chunkName(row.upload_id, row.idx), row);
  }
  const uploads = new Set(
    (await all("select id from uploads")).map((row) => row.id)
  );

  chunkBytes = 0;
  for (const directory of await fs.promises.readdir(config.paths.chunks)) {
    const fullPath = path.join(config.paths.chunks, directory);
    if (!UPLOAD_ID_PATTERN.test(directory) || !uploads.has(directory)) {
      await fs.promises.rm(fullPath, { recursive: true, force: true });
      continue;
    }
    for (const entry of await fs.promises.readdir(fullPath)) {
      const file = path.join(fullPath, entry);
      const name = chunkName(directory, entry);
      const row = local.get(name);
      if (!row) {
        await fs.promises.rm(file, { force: true });
        continue;
      }
      const stat = await fs.promises.stat(file);
      if (stat.size !== row.size) {
        await fs.promises.rm(file, { force: true });
        continue;
      }
      local.delete(name);
      chunkBytes += stat.size;
      lastUsed.set(name, stat.mtimeMs);
    }
  }
  // Rows whose local file is gone: available from S3, or lost.
  for (const row of local.values()) {
    if (row.remote) {
      await run("update chunks set local = 0 where upload_id = ? and idx = ?", [
        row.upload_id,
        row.idx,
      ]);
    } else {
      await run("delete from chunks where upload_id = ? and idx = ?", [
        row.upload_id,
        row.idx,
      ]);
    }
  }
}

const timers = [];

export async function startStorage() {
  await reconcileLocal();
  await collectGarbage();
  if (!remote) return;
  const every = (seconds, task, label) => {
    const timer = setInterval(() => {
      task().catch((error) =>
        console.error(`${label} failed`, error?.stack || error)
      );
    }, seconds * 1000);
    timer.unref();
    timers.push(timer);
  };
  every(config.storage.s3.syncInterval, sync, "S3 sync");
  every(config.storage.s3.reconcileInterval, () => sweepRemote(), "S3 sweep");
  relievePressure();
}

// Stops background work; with S3, syncs once more so a clean shutdown loses
// nothing.
export async function stopStorage() {
  timers.splice(0).forEach(clearInterval);
  if (!remote) return;
  await syncing?.catch(() => {});
  await relieving;
  await sync();
}

export async function storageStatus() {
  return {
    backend: config.storage.backend,
    localBytes: await usage(),
    localLimit: diskLimit,
  };
}
