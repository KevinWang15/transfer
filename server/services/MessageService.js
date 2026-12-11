import fs from "fs";
import path from "path";

import {
  CLIENT_ID_PATTERN,
  MESSAGE_MAX_ENVELOPE_CHARS,
  SOCKET_EVENTS,
  UPLOAD_ID_PATTERN,
} from "../../src/shared/protocol.js";
import config from "../config.js";
import { all, get, run } from "../database.js";
import { HttpError } from "../utils/httpError.js";
import { pruneIdleRooms } from "./RoomService.js";

const ENVELOPE_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export function roomChannel(roomId) {
  return `room:${roomId}`;
}

function serializeMessage(row) {
  return {
    id: row.id,
    clientId: row.client_id || null,
    kind: row.kind,
    envelope: row.envelope,
    ...(row.kind === "file"
      ? { blob: { id: row.blob_id, size: row.blob_size } }
      : {}),
    createdAt: row.created_at,
  };
}

export function assertEnvelope(envelope) {
  if (
    typeof envelope !== "string" ||
    envelope.length < 40 ||
    envelope.length > MESSAGE_MAX_ENVELOPE_CHARS ||
    !ENVELOPE_PATTERN.test(envelope)
  ) {
    throw new HttpError(400, "INVALID_ENVELOPE", "Invalid encrypted message");
  }
}

export function assertClientId(clientId) {
  if (
    clientId !== undefined &&
    clientId !== null &&
    (typeof clientId !== "string" || !CLIENT_ID_PATTERN.test(clientId))
  ) {
    throw new HttpError(400, "INVALID_CLIENT_ID", "Invalid client ID");
  }
}

function blobPath(blobId) {
  if (!UPLOAD_ID_PATTERN.test(blobId)) {
    throw new Error("Invalid blob ID");
  }
  return path.join(config.paths.blobs, blobId);
}

async function removeBlob(blobId) {
  if (!blobId) return;
  try {
    await fs.promises.unlink(blobPath(blobId));
  } catch (error) {
    if (error.code !== "ENOENT") {
      console.error("failed to delete blob", blobId, error);
    }
  }
}

export async function listMessages(roomId) {
  const rows = await all(
    "select * from messages where room_id = ? order by created_at asc, id asc",
    [roomId]
  );
  return rows.map(serializeMessage);
}

export async function findMessageByBlob(roomId, blobId) {
  const row = await get(
    "select * from messages where room_id = ? and blob_id = ?",
    [roomId, blobId]
  );
  return row ? serializeMessage(row) : null;
}

async function insertMessage(
  roomId,
  { clientId, kind, envelope, blobId = null, blobSize = null },
  { io }
) {
  assertClientId(clientId);
  assertEnvelope(envelope);
  const { changes, lastID } = await run(
    `insert or ignore into messages
       (room_id, client_id, kind, envelope, blob_id, blob_size, created_at)
     values (?, ?, ?, ?, ?, ?, ?)`,
    [roomId, clientId || null, kind, envelope, blobId, blobSize, Date.now()]
  );

  let row;
  if (changes) {
    row = await get("select * from messages where id = ?", [lastID]);
  } else {
    // A retried request: return the message that the first attempt stored.
    row = clientId
      ? await get(
          "select * from messages where room_id = ? and client_id = ?",
          [roomId, clientId]
        )
      : blobId
      ? await get("select * from messages where blob_id = ?", [blobId])
      : null;
    if (!row || row.room_id !== roomId) {
      throw new HttpError(409, "MESSAGE_CONFLICT", "Message ID already used");
    }
    return serializeMessage(row);
  }

  const message = serializeMessage(row);
  try {
    await pruneRoom(roomId, { io });
  } catch (error) {
    console.error("failed to prune messages", error);
  }
  io.to(roomChannel(roomId)).emit(SOCKET_EVENTS.messageCreated, message);
  return message;
}

export function addTextMessage(roomId, { clientId, envelope }, context) {
  return insertMessage(roomId, { clientId, kind: "text", envelope }, context);
}

export function addFileMessage(
  roomId,
  { clientId, envelope, blobId, blobSize },
  context
) {
  return insertMessage(
    roomId,
    { clientId, kind: "file", envelope, blobId, blobSize },
    context
  );
}

export async function deleteMessage(roomId, messageId, { io }) {
  const row = await get("select * from messages where room_id = ? and id = ?", [
    roomId,
    messageId,
  ]);
  if (!row) return false;
  const { changes } = await run(
    "delete from messages where room_id = ? and id = ?",
    [roomId, messageId]
  );
  await removeBlob(row.blob_id);
  if (changes) {
    io.to(roomChannel(roomId)).emit(SOCKET_EVENTS.messageDeleted, {
      id: messageId,
    });
  }
  return changes > 0;
}

export async function clearRoom(roomId, { io }) {
  const rows = await all(
    "select blob_id from messages where room_id = ? and blob_id is not null",
    [roomId]
  );
  await run("delete from messages where room_id = ?", [roomId]);
  await Promise.all(rows.map((row) => removeBlob(row.blob_id)));
  io.to(roomChannel(roomId)).emit(SOCKET_EVENTS.roomCleared, {});
}

async function pruneRoom(roomId, { io } = {}, now = Date.now()) {
  const cutoff = now - config.retention.ttl * 1000;
  const rows = await all(
    "select id, blob_id, created_at from messages where room_id = ? order by created_at asc, id asc",
    [roomId]
  );
  const excess = Math.max(0, rows.length - config.retention.maxMessages);
  const expired = rows.filter((row) => row.created_at < cutoff).length;
  const doomed = rows.slice(0, Math.max(excess, expired));

  for (const row of doomed) {
    await run("delete from messages where id = ?", [row.id]);
    await removeBlob(row.blob_id);
    io?.to(roomChannel(roomId)).emit(SOCKET_EVENTS.messageDeleted, {
      id: row.id,
    });
  }
  return doomed.length;
}

export function startPeriodicPrune({ getIo }) {
  let pruning = false;
  const prune = async () => {
    if (pruning) return;
    pruning = true;
    try {
      const rooms = await all("select distinct room_id from messages");
      for (const { room_id: roomId } of rooms) {
        await pruneRoom(roomId, { io: getIo() });
      }
      await pruneIdleRooms();
    } catch (error) {
      console.error("failed to prune messages", error);
    } finally {
      pruning = false;
    }
  };
  const timer = setInterval(prune, config.retention.pruneInterval * 1000);
  timer.unref();
  return timer;
}
