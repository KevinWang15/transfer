// Remembers unlocked sessions on this device.
//
// The password itself is never stored. We keep the PBKDF2 output instead,
// which unlocks this one session without the slow derivation step and can't
// open any other session. It can still be used to test password guesses
// offline, so anyone with this browser profile could try to recover a weak
// password.
//
// Drafts and upload-resume records (which hold file keys) are kept in this
// browser only while the session is remembered, and are deleted with it.

export const KEY_STORAGE_KEY = "transfer.sessions";
export const DRAFT_PREFIX = "transfer.draft.";
export const UPLOAD_RESUME_PREFIX = "transfer.upload.";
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
  removeKey(sessionId);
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

export function isRemembered(sessionId) {
  return validRecord(readAll()[sessionId]);
}

function forgetSessionData(sessionId) {
  const store = storage();
  if (!store) return;
  try {
    store.removeItem(`${DRAFT_PREFIX}${sessionId}`);
    for (let index = store.length - 1; index >= 0; index -= 1) {
      const key = store.key(index);
      if (!key?.startsWith(UPLOAD_RESUME_PREFIX)) continue;
      try {
        if (JSON.parse(store.getItem(key))?.sessionId === sessionId) {
          store.removeItem(key);
        }
      } catch {
        store.removeItem(key);
      }
    }
  } catch {
    // Nothing else can be done when storage is unavailable.
  }
}

function removeKey(sessionId) {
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

// Locks the session on this device: drops its key and everything stored
// alongside it.
export function forgetSessionKey(sessionId) {
  removeKey(sessionId);
  forgetSessionData(sessionId);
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
