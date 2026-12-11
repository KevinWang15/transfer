// Database snapshots for S3 storage. The local disk can fail, so the
// database is copied to S3 whenever it has changed, at most once per sync
// interval, and restored from there when the local copy is missing.
import fs from "fs";
import path from "path";
import { pipeline } from "stream/promises";
import zlib from "zlib";
import sqlite3 from "sqlite3";

import { getRemote } from "./s3Remote.js";

function openDatabase(file) {
  const db = new sqlite3.Database(file);
  const exec = (sql) =>
    new Promise((resolve, reject) =>
      db.exec(sql, (error) => (error ? reject(error) : resolve()))
    );
  const close = () =>
    new Promise((resolve, reject) =>
      db.close((error) => (error ? reject(error) : resolve()))
    );
  return { exec, close };
}

export async function restoreDatabaseIfMissing(databasePath) {
  const remote = getRemote();
  if (!remote || fs.existsSync(databasePath)) return;
  const snapshot = await remote.getSnapshot();
  if (!snapshot) {
    console.log("no database snapshot in S3; starting with an empty database");
    return;
  }
  const incoming = `${databasePath}.restoring`;
  await pipeline(
    snapshot.body,
    zlib.createGunzip(),
    fs.createWriteStream(incoming)
  );
  await fs.promises.rename(incoming, databasePath);
  console.log(
    `restored the database from the S3 snapshot of ${snapshot.lastModified?.toISOString()}`
  );
}

// Turns a point-in-time copy of the live database into a snapshot that is
// consistent with S3 on its own, then uploads it. A restore brings back no
// local files, so the snapshot keeps only what S3 holds: file messages whose
// chunks aren't all in S3 yet, and chunks only on local disk, are dropped
// from the copy (the live database keeps them for the next snapshot).
export async function uploadSnapshot(copyPath) {
  const remote = getRemote();
  const copy = openDatabase(copyPath);
  try {
    await copy.exec(`
      pragma foreign_keys = on;
      delete from messages where blob_id in (
        select upload_id from chunks where remote = 0
      ) or (kind = 'file' and blob_id not in (
        select id from uploads where status = 'complete'
      ));
      delete from chunks where remote = 0;
      update chunks set local = 0;
      delete from local_garbage;
    `);
  } finally {
    await copy.close();
  }
  const compressed = `${copyPath}.gz`;
  try {
    await pipeline(
      fs.createReadStream(copyPath),
      zlib.createGzip(),
      fs.createWriteStream(compressed)
    );
    const { size } = await fs.promises.stat(compressed);
    await remote.putSnapshot(compressed, size);
    return size;
  } finally {
    await fs.promises.unlink(compressed).catch(() => {});
  }
}

export function snapshotCopyPath(tempDir) {
  return path.join(tempDir, `snapshot-${Date.now()}.sqlite3`);
}
