import fs from "fs";
import sqlite3 from "sqlite3";

import config from "./config.js";
import { restoreDatabaseIfMissing } from "./storage/backup.js";

fs.mkdirSync(config.paths.dataDir, { recursive: true });
// With S3 storage, a lost local disk comes back from the latest snapshot.
await restoreDatabaseIfMissing(config.paths.database);
const db = new sqlite3.Database(config.paths.database);

// Counts row changes, so backups can skip snapshots when nothing changed.
let changeCount = 0;
export const changesSoFar = () => changeCount;

export function run(query, params = []) {
  return new Promise((resolve, reject) => {
    db.run(query, params, function (error) {
      if (error) {
        reject(error);
        return;
      }
      changeCount += this.changes;
      resolve({ changes: this.changes, lastID: this.lastID });
    });
  });
}

export function get(query, params = []) {
  return new Promise((resolve, reject) => {
    db.get(query, params, (error, row) =>
      error ? reject(error) : resolve(row)
    );
  });
}

export function all(query, params = []) {
  return new Promise((resolve, reject) => {
    db.all(query, params, (error, rows) =>
      error ? reject(error) : resolve(rows)
    );
  });
}

async function createTables() {
  await run("pragma journal_mode = wal");
  // Keep the write-ahead log small (it counts toward the local disk limit):
  // checkpoint every ~512 KiB and truncate it to 1 MiB afterwards.
  await run("pragma wal_autocheckpoint = 128");
  await run("pragma journal_size_limit = 1048576");
  await run("pragma foreign_keys = on");
  // The server stores only what it needs to route and expire data. Everything
  // a person typed or uploaded is inside `envelope` or the file chunks,
  // encrypted with keys the server doesn't keep.
  await run(`
    create table if not exists rooms (
      id text primary key,
      verifier blob not null,
      salt text not null,
      kdf text not null,
      created_at integer not null,
      last_active_at integer not null
    )
  `);
  await run(`
    create table if not exists messages (
      id integer primary key autoincrement,
      room_id text not null references rooms (id) on delete cascade,
      client_id text,
      kind text not null check (kind in ('text', 'file')),
      envelope text not null,
      blob_id text,
      blob_size integer,
      created_at integer not null
    )
  `);
  await run(
    "create index if not exists messages_room_order on messages (room_id, created_at, id)"
  );
  // The retention sweep looks up expired messages across all sessions.
  await run(
    "create index if not exists messages_created on messages (created_at)"
  );
  await run(
    "create unique index if not exists messages_client_id on messages (room_id, client_id) where client_id is not null"
  );
  await run(
    "create unique index if not exists messages_blob_id on messages (blob_id) where blob_id is not null"
  );

  // Files are stored as their encrypted chunks and never merged: a download
  // streams the chunks in order. `local` and `remote` say where each chunk
  // is: the scratch directory, S3, or both. A command-line upload learns its
  // chunk count only when its stream ends.
  await run(`
    create table if not exists uploads (
      id text primary key,
      room_id text not null references rooms (id) on delete cascade,
      chunk_size integer not null,
      total_chunks integer,
      status text not null check (status in ('uploading', 'complete')),
      updated_at integer not null,
      -- Resumable command-line uploads only: the file key and metadata,
      -- encrypted with the session's message key, until the upload finishes.
      sealed_metadata text
    )
  `);
  await run(`
    create table if not exists chunks (
      upload_id text not null references uploads (id) on delete cascade,
      idx integer not null,
      size integer not null,
      local integer not null default 1,
      remote integer not null default 0,
      primary key (upload_id, idx)
    ) without rowid
  `);
  await run(
    "create index if not exists chunks_unsynced on chunks (remote, upload_id)"
  );

  // Cleanup queues, filled by triggers so no deletion path can forget them.
  // Deleting a message deletes its upload; deleting an upload (directly, or
  // with its session) deletes its chunks.
  await run(
    "create table if not exists local_garbage (upload_id text primary key) without rowid"
  );
  await run(
    "create table if not exists remote_garbage (key text primary key) without rowid"
  );
  await run(`
    create trigger if not exists messages_release_upload
    after delete on messages when old.blob_id is not null
    begin delete from uploads where id = old.blob_id; end
  `);
  await run(`
    create trigger if not exists uploads_release_files
    after delete on uploads
    begin insert or ignore into local_garbage (upload_id) values (old.id); end
  `);
  await run(`
    create trigger if not exists chunks_release_object
    after delete on chunks when old.remote = 1
    begin
      insert or ignore into remote_garbage (key)
      values (old.upload_id || '/' || old.idx);
    end
  `);
}

await createTables();
