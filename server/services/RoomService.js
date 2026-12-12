import crypto from "crypto";

import {
  ACCESS_TOKEN_PATTERN,
  isValidKdf,
  ROOM_ID_PATTERN,
  SALT_PATTERN,
} from "../../src/shared/protocol.js";
import config from "../config.js";
import { get, run } from "../database.js";
import { addressGroup } from "../utils/clientAddress.js";
import { HttpError } from "../utils/httpError.js";

const TOUCH_INTERVAL_MS = 60 * 1000;

function verifierFor(token) {
  return crypto.createHash("sha256").update(token, "utf8").digest();
}

function assertRoomId(roomId) {
  if (typeof roomId !== "string" || !ROOM_ID_PATTERN.test(roomId)) {
    throw new HttpError(400, "INVALID_ROOM", "Invalid session ID");
  }
}

export function bearerToken(header) {
  const match = /^Bearer ([A-Za-z0-9_-]+)$/.exec(String(header || ""));
  return match && ACCESS_TOKEN_PATTERN.test(match[1]) ? match[1] : null;
}

// Wrong-password limiting, per client (IPv6 grouped by /64) and session.
// An attempt counts from the moment it starts, so a burst of concurrent
// guesses can't slip past the limit before the first one is judged; it stops
// counting only if it turns out to be correct.
const attempts = new Map();

function attemptKey(roomId, clientAddress) {
  return `${addressGroup(clientAddress)}|${roomId}`;
}

function activeAttempts(key, now = Date.now()) {
  const windowStart = now - config.auth.failureWindow * 1000;
  const recent = (attempts.get(key) || []).filter(
    (attempt) => attempt.time > windowStart
  );
  if (recent.length) attempts.set(key, recent);
  else attempts.delete(key);
  return recent;
}

function assertNotLimited(key) {
  const recent = activeAttempts(key);
  if (recent.length >= config.auth.maxFailures) {
    const retryAfter = Math.ceil(
      (recent[0].time + config.auth.failureWindow * 1000 - Date.now()) / 1000
    );
    throw new HttpError(
      429,
      "TOO_MANY_ATTEMPTS",
      "Too many incorrect passwords. Try again later.",
      { retryAfter: Math.max(1, retryAfter) }
    );
  }
  return recent;
}

function beginAttempt(key) {
  const recent = assertNotLimited(key);
  const attempt = { time: Date.now() };
  attempts.set(key, [...recent, attempt]);
  return {
    // A correct or inconclusive attempt is not a failed guess.
    release() {
      const list = attempts.get(key);
      if (!list) return;
      const remaining = list.filter((entry) => entry !== attempt);
      if (remaining.length) attempts.set(key, remaining);
      else attempts.delete(key);
    },
  };
}

// Bound the limiter's memory if many distinct clients fail once and leave.
const sweep = setInterval(() => {
  for (const key of attempts.keys()) activeAttempts(key);
}, 60 * 1000);
sweep.unref();

export async function findRoom(roomId) {
  assertRoomId(roomId);
  const row = await get("select * from rooms where id = ?", [roomId]);
  return row ? { ...row, kdf: JSON.parse(row.kdf) } : null;
}

export function publicRoom(room) {
  return room
    ? { exists: true, salt: room.salt, kdf: room.kdf }
    : { exists: false };
}

export async function createRoom(roomId, { salt, kdf, token }) {
  assertRoomId(roomId);
  if (typeof salt !== "string" || !SALT_PATTERN.test(salt)) {
    throw new HttpError(400, "INVALID_SALT", "Invalid key salt");
  }
  if (!isValidKdf(kdf)) {
    throw new HttpError(400, "INVALID_KDF", "Unsupported key derivation");
  }
  if (!token) {
    throw new HttpError(401, "UNAUTHORIZED", "A session key is required");
  }
  const now = Date.now();
  const normalizedKdf = {
    name: kdf.name,
    hash: kdf.hash,
    iterations: kdf.iterations,
  };
  const { changes } = await run(
    `insert or ignore into rooms (id, verifier, salt, kdf, created_at, last_active_at)
     values (?, ?, ?, ?, ?, ?)`,
    [roomId, verifierFor(token), salt, JSON.stringify(normalizedKdf), now, now]
  );
  if (!changes) {
    throw new HttpError(
      409,
      "ROOM_EXISTS",
      "This session already has a password"
    );
  }
  return { exists: true, salt, kdf: normalizedKdf };
}

// Lets callers refuse a locked-out client before doing expensive work, such
// as deriving keys from a password.
export function assertAttemptAllowed(roomId, clientAddress) {
  assertNotLimited(attemptKey(roomId, clientAddress));
}

export async function authenticate(roomId, token, clientAddress) {
  assertRoomId(roomId);
  // A request without credentials is not a guess. Counting it would let any
  // web page lock users out with a few image tags.
  if (!token) {
    throw new HttpError(401, "UNAUTHORIZED", "A session key is required");
  }
  const attempt = beginAttempt(attemptKey(roomId, clientAddress));
  let failed = false;
  try {
    const room = await findRoom(roomId);
    if (!room) {
      throw new HttpError(404, "ROOM_NOT_FOUND", "This session does not exist");
    }
    const expected = Buffer.from(room.verifier);
    const actual = verifierFor(token);
    if (
      expected.length !== actual.length ||
      !crypto.timingSafeEqual(expected, actual)
    ) {
      failed = true;
      throw new HttpError(401, "INCORRECT_PASSWORD", "Incorrect password");
    }
    const now = Date.now();
    if (now - room.last_active_at > TOUCH_INTERVAL_MS) {
      await run("update rooms set last_active_at = ? where id = ?", [
        now,
        roomId,
      ]);
    }
    return room;
  } finally {
    if (!failed) attempt.release();
  }
}

export function requireRoom(request, response, next) {
  const token = bearerToken(request.headers.authorization);
  authenticate(request.params.roomId, token, request.ip)
    .then((room) => {
      request.room = room;
      next();
    })
    .catch(next);
}

export async function pruneIdleRooms(now = Date.now()) {
  const cutoff = now - config.retention.emptySessionTtl * 1000;
  const { changes } = await run(
    `delete from rooms
      where last_active_at < ?
        and not exists (select 1 from messages where messages.room_id = rooms.id)`,
    [cutoff]
  );
  return changes;
}
