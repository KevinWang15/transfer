import fs from "fs";
import sqlite3 from "sqlite3";

import config from "./config.js";

fs.mkdirSync(config.paths.dataDir, { recursive: true });
const db = new sqlite3.Database(config.paths.database);

export function run(query, params = []) {
  return new Promise((resolve, reject) => {
    db.run(query, params, function (error) {
      if (error) reject(error);
      else resolve({ changes: this.changes, lastID: this.lastID });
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
  await run("pragma foreign_keys = on");
  // The server stores only what it needs to route and expire data. Everything
  // a person typed or uploaded is inside `envelope` or the blob, encrypted by
  // the browser with a key derived from the session password.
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
  await run(
    "create unique index if not exists messages_client_id on messages (room_id, client_id) where client_id is not null"
  );
  await run(
    "create unique index if not exists messages_blob_id on messages (blob_id) where blob_id is not null"
  );
}

await createTables();
