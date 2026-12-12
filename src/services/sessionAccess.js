import ApiClient from "../apiclient/apiClient.js";
import { base64UrlToBytes, bytesToBase64Url } from "../crypto/encoding.js";
import {
  createKeyParameters,
  deriveSessionKeys,
  roomIdForSession,
  sessionKeysFromMaster,
} from "../crypto/keys.js";
import {
  forgetSessionKey,
  loadSessionKey,
  saveSessionKey,
  touchSessionKey,
} from "../utils/keyStore.js";
import SessionVault from "./vault.js";

class AccessError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "AccessError";
    this.code = code;
    this.details = details;
  }
}

export async function lookUpSession(sessionId) {
  const roomId = await roomIdForSession(sessionId);
  const room = await ApiClient.getRoom(roomId);
  return { roomId, room };
}

function accessErrorFrom(error) {
  if (error.code === "INCORRECT_PASSWORD") {
    return new AccessError("INCORRECT_PASSWORD", "That password is incorrect.");
  }
  if (error.code === "TOO_MANY_ATTEMPTS") {
    return new AccessError(
      "TOO_MANY_ATTEMPTS",
      "Too many incorrect attempts. Wait a few minutes and try again.",
      { retryAfter: error.details?.retryAfter }
    );
  }
  return error;
}

async function verify(roomId, token) {
  try {
    await ApiClient.listMessages(roomId, token);
  } catch (error) {
    throw accessErrorFrom(error);
  }
}

function vaultFor(sessionId, roomId, keys) {
  return new SessionVault({
    sessionId,
    roomId,
    messageKey: keys.messageKey,
    token: keys.token,
  });
}

// Opens a session with the password someone typed. If the session does not
// exist yet, this creates it and makes the password its key.
export async function unlockWithPassword(
  sessionId,
  { roomId, room },
  password,
  { remember = true } = {}
) {
  let parameters = room.exists ? room : createKeyParameters();
  let keys = await deriveSessionKeys(password, parameters);
  let created = false;

  if (!room.exists) {
    try {
      await ApiClient.createRoom(roomId, { ...parameters, token: keys.token });
      created = true;
    } catch (error) {
      if (error.code !== "ROOM_EXISTS") throw error;
      // Someone else created it a moment ago; join it with the same password.
      parameters = await ApiClient.getRoom(roomId);
      keys = await deriveSessionKeys(password, parameters);
    }
  }
  if (!created) await verify(roomId, keys.token);

  const remembered = saveSessionKey(
    sessionId,
    {
      master: bytesToBase64Url(keys.master),
      salt: parameters.salt,
      kdf: parameters.kdf,
    },
    { remember }
  );
  return { vault: vaultFor(sessionId, roomId, keys), created, remembered };
}

// Opens a session with a key this browser remembered. Returns null when
// there is no remembered key, or { reset: true } when it no longer applies
// and the person has to enter the password. `restored` says the session had
// been deleted and was set up again with the same key.
export async function unlockWithStoredKey(sessionId, { roomId, room }) {
  const record = loadSessionKey(sessionId);
  if (!record) return null;
  if (room.exists && room.salt !== record.salt) {
    // The session expired and was re-created with a different password.
    forgetSessionKey(sessionId);
    return { reset: true };
  }

  const keys = await sessionKeysFromMaster(base64UrlToBytes(record.master));
  if (!room.exists) {
    // The session expired while idle. Re-create it with the same key so the
    // password people already share keeps working.
    try {
      await ApiClient.createRoom(roomId, {
        salt: record.salt,
        kdf: record.kdf,
        token: keys.token,
      });
    } catch (error) {
      if (error.code !== "ROOM_EXISTS") throw error;
      return unlockWithStoredKey(sessionId, {
        roomId,
        room: await ApiClient.getRoom(roomId),
      });
    }
  } else {
    try {
      await verify(roomId, keys.token);
    } catch (error) {
      if (error.code === "INCORRECT_PASSWORD") {
        forgetSessionKey(sessionId);
        return { reset: true };
      }
      throw error;
    }
  }
  if (record.remembered) touchSessionKey(sessionId);
  return {
    vault: vaultFor(sessionId, roomId, keys),
    remembered: record.remembered,
    restored: !room.exists,
  };
}
