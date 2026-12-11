// Remembers unlocked sessions on this device.
//
// The password itself is never stored. We keep the PBKDF2 output instead,
// which unlocks this one session without the slow derivation step and is
// useless for guessing the password or opening any other session.

export const KEY_STORAGE_KEY = "transfer.sessions";
const memoryKeys = new Map();

function storage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function readAll() {
  try {
    const value = JSON.parse(storage()?.getItem(KEY_STORAGE_KEY) || "{}");
    return value && typeof value === "object" && !Array.isArray(value)
      ? value
      : {};
  } catch {
    return {};
  }
}

function writeAll(records) {
  storage()?.setItem(KEY_STORAGE_KEY, JSON.stringify(records));
}

function validRecord(record) {
  return Boolean(
    record &&
      typeof record.master === "string" &&
      typeof record.salt === "string" &&
      record.kdf &&
      typeof record.kdf === "object"
  );
}

export function loadSessionKey(sessionId) {
  if (memoryKeys.has(sessionId)) return memoryKeys.get(sessionId);
  const records = readAll();
  const record = Object.prototype.hasOwnProperty.call(records, sessionId)
    ? records[sessionId]
    : null;
  return validRecord(record) ? { ...record, remembered: true } : null;
}

export function saveSessionKey(sessionId, record, { remember = true } = {}) {
  const value = {
    master: record.master,
    salt: record.salt,
    kdf: record.kdf,
    savedAt: Date.now(),
  };
  forgetSessionKey(sessionId);
  if (remember) {
    try {
      writeAll({ ...readAll(), [sessionId]: value });
      return true;
    } catch {
      // Storage may be full or disabled; fall back to this page only.
    }
  }
  memoryKeys.set(sessionId, { ...value, remembered: false });
  return false;
}

export function touchSessionKey(sessionId) {
  const records = readAll();
  if (!validRecord(records[sessionId])) return;
  try {
    writeAll({
      ...records,
      [sessionId]: { ...records[sessionId], lastOpenedAt: Date.now() },
    });
  } catch {
    // Ordering recent sessions is a convenience only.
  }
}

export function forgetSessionKey(sessionId) {
  memoryKeys.delete(sessionId);
  const records = readAll();
  if (!Object.prototype.hasOwnProperty.call(records, sessionId)) return;
  delete records[sessionId];
  try {
    writeAll(records);
  } catch {
    // Nothing else can be done when storage is unavailable.
  }
}

export function listRememberedSessions() {
  return Object.entries(readAll())
    .filter(([, record]) => validRecord(record))
    .map(([sessionId, record]) => ({
      sessionId,
      lastOpenedAt: record.lastOpenedAt || record.savedAt,
    }))
    .sort((left, right) => right.lastOpenedAt - left.lastOpenedAt);
}
