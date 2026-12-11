// Password access for the command-line API and MCP.
//
// These callers can't run the browser's encryption, so they send the session
// password to the server in the Authorization header (HTTP Basic). The server
// uses it within that one request to derive the session's keys, then drops
// it. The password is never stored, cached, or logged, and never appears in
// errors or responses.
import {
  createKeyParameters,
  deriveSessionKeys,
  roomIdForSession,
} from "../../src/crypto/keys.js";
import SessionVault from "../../src/services/vault.js";
import {
  isValidSessionId,
  MIN_PASSWORD_LENGTH,
} from "../../src/shared/protocol.js";
import { HttpError } from "../utils/httpError.js";
import {
  assertAttemptAllowed,
  authenticate,
  createRoom,
  findRoom,
} from "./RoomService.js";

export const API_DEVICE = Object.freeze({
  id: "transfer-api",
  name: "Command line",
});
export const MCP_DEVICE = Object.freeze({ id: "transfer-mcp", name: "MCP" });

// Each derivation costs about a third of a second of CPU (600,000 PBKDF2
// iterations), so bound how many run at once and how many may wait.
const MAX_CONCURRENT_DERIVATIONS = 2;
const MAX_WAITING_DERIVATIONS = 32;
let runningDerivations = 0;
const waitingDerivations = [];

async function deriveKeys(password, parameters) {
  if (runningDerivations >= MAX_CONCURRENT_DERIVATIONS) {
    if (waitingDerivations.length >= MAX_WAITING_DERIVATIONS) {
      throw new HttpError(503, "BUSY", "The server is busy. Try again soon.", {
        retryAfter: 5,
      });
    }
    await new Promise((resolve) => waitingDerivations.push(resolve));
  }
  runningDerivations += 1;
  try {
    const { messageKey, token } = await deriveSessionKeys(password, parameters);
    return { messageKey, token };
  } finally {
    runningDerivations -= 1;
    waitingDerivations.shift()?.();
  }
}

const CREDENTIALS_HELP =
  'Send the session ID and password as HTTP Basic credentials, for example: curl -u "$SESSION_ID:$PASSWORD"';

// Returns { sessionId, password } from an `Authorization: Basic` header, or
// null when the header is missing or malformed.
export function parseBasicCredentials(header) {
  const match = /^Basic\s+([A-Za-z0-9+/]+={0,2})$/i.exec(
    String(header || "").trim()
  );
  if (!match) return null;
  const decoded = Buffer.from(match[1], "base64").toString("utf8");
  const separator = decoded.indexOf(":");
  const sessionId = decoded.slice(0, separator);
  const password = decoded.slice(separator + 1);
  return separator > 0 && isValidSessionId(sessionId) && password
    ? { sessionId, password }
    : null;
}

export function requireCredentials(header) {
  const credentials = parseBasicCredentials(header);
  if (!credentials) {
    throw new HttpError(401, "MISSING_CREDENTIALS", CREDENTIALS_HELP);
  }
  return credentials;
}

// Passwords in URLs end up in access logs and shell history, so refuse them
// outright rather than ignoring them.
export function assertNoPasswordInQuery(query) {
  if (Object.keys(query || {}).some((key) => /pass/i.test(key))) {
    throw new HttpError(
      400,
      "PASSWORD_IN_URL",
      `Never put the password in the URL. ${CREDENTIALS_HELP}`
    );
  }
}

// Unlocks a session with its password for one request. With `create`, a
// session that doesn't exist yet is created with this password.
export async function openSession(
  { sessionId, password },
  { clientAddress, device, create = false }
) {
  const roomId = await roomIdForSession(sessionId);
  // Refuse a locked-out client before spending CPU on its password.
  assertAttemptAllowed(roomId, clientAddress);

  let room = await findRoom(roomId);
  let keys;
  if (!room) {
    if (!create) {
      throw new HttpError(404, "ROOM_NOT_FOUND", "This session does not exist");
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      throw new HttpError(
        400,
        "PASSWORD_TOO_SHORT",
        `New sessions need a password of at least ${MIN_PASSWORD_LENGTH} characters`
      );
    }
    const parameters = createKeyParameters();
    keys = await deriveKeys(password, parameters);
    try {
      await createRoom(roomId, { ...parameters, token: keys.token });
    } catch (error) {
      if (error.code !== "ROOM_EXISTS") throw error;
      // Created by someone else a moment ago: join it with this password.
      room = await findRoom(roomId);
      keys = null;
    }
  }
  if (!keys) {
    keys = await deriveKeys(password, room);
    await authenticate(roomId, keys.token, clientAddress);
  }

  return new SessionVault({
    sessionId,
    roomId,
    messageKey: keys.messageKey,
    token: keys.token,
    device,
  });
}

// `baseUrl` is the app's absolute URL, including BASE_PATH (see siteUrl.js).
export function fileUrl(baseUrl, fileId) {
  return `${baseUrl}/attachments/${encodeURIComponent(fileId)}`;
}

// The plaintext shape returned by the API and MCP for a decrypted message.
export function describeMessage(message, baseUrl) {
  const base = {
    id: message.id,
    createdAt: message.createdAt,
    sender: message.sender.name,
  };
  const { data } = message;
  if (data.type === "text") {
    return { ...base, data: { type: "text", text: data.text } };
  }
  if (data.type === "file") {
    const fileId = data.file.uploadId;
    return {
      ...base,
      data: {
        type: "file",
        filename: data.filename,
        size: data.size,
        mime: data.mime,
        fileId,
        url: fileUrl(baseUrl, fileId),
      },
    };
  }
  return { ...base, data: { type: "undecryptable" } };
}
