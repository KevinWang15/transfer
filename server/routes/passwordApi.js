// The command-line API: plaintext endpoints for scripts, authorized with the
// session password as HTTP Basic credentials. See services/PasswordAccess.js
// for how the password is handled.
import busboy from "busboy";
import express from "express";

import { MessageTooLargeError } from "../../src/crypto/envelope.js";
import {
  addTextMessage,
  clearRoom,
  deleteMessage,
  listMessages,
} from "../services/MessageService.js";
import {
  API_DEVICE,
  assertNoPasswordInQuery,
  describeMessage,
  fileUrl,
  openSession,
  requireCredentials,
} from "../services/PasswordAccess.js";
import {
  appendToUpload,
  discardStaging,
  encryptToStaging,
  publishStaged,
  resumableStatus,
  sendFile,
  startResumableUpload,
} from "../services/PlaintextFiles.js";
import { asyncRoute, HttpError } from "../utils/httpError.js";

const MAX_FIELD_BYTES = 1024 * 1024;

const originOf = (request) => `${request.protocol}://${request.get("host")}`;

// The app itself never calls these endpoints, so a request from a browser
// page is refused. Without that, a page on another site could ride on Basic
// credentials a browser had cached.
function guard(request, response, next) {
  response.set("Cache-Control", "no-store");
  if (request.headers.origin) {
    next(
      new HttpError(
        403,
        "BROWSER_ORIGIN",
        "This endpoint is for scripts and agents, not web pages"
      )
    );
    return;
  }
  try {
    assertNoPasswordInQuery(request.query);
    next();
  } catch (error) {
    next(error);
  }
}

function assertSameSession(sessionId, credentials) {
  if (sessionId !== undefined && sessionId !== credentials.sessionId) {
    throw new HttpError(
      400,
      "SESSION_MISMATCH",
      "The session ID doesn't match the one in the credentials"
    );
  }
}

// Parses a multipart or URL-encoded form. With `onFile`, the part named
// "file" is handed over as a stream as soon as it starts.
function parseForm(request, { onFile } = {}) {
  return new Promise((resolve, reject) => {
    let parser;
    try {
      parser = busboy({
        headers: request.headers,
        limits: {
          fields: 16,
          fieldSize: MAX_FIELD_BYTES,
          files: onFile ? 1 : 0,
        },
      });
    } catch {
      reject(
        new HttpError(400, "INVALID_FORM", "Send the fields as form data")
      );
      return;
    }
    const fail = (error) => {
      request.unpipe(parser);
      request.resume();
      // Ends any file stream still being encrypted, which cleans it up.
      parser.destroy(error);
      reject(error);
    };
    const fields = {};
    let file = null;
    parser.on("field", (name, value, info) => {
      if (info.valueTruncated) {
        fail(
          new HttpError(
            413,
            "FIELD_TOO_LARGE",
            `The ${name} field is too large`
          )
        );
      }
      fields[name] = value;
    });
    parser.on("file", (name, stream, info) => {
      if (name !== "file" || file) {
        stream.resume();
        return;
      }
      file = onFile(stream, info);
      file.catch(fail);
    });
    parser.on("error", () =>
      fail(new HttpError(400, "INVALID_FORM", "The form data is malformed"))
    );
    parser.on("close", () => {
      Promise.resolve(file).then(
        (value) => resolve({ fields, file: value }),
        reject
      );
    });
    request.pipe(parser);
  });
}

async function readTextFields(request) {
  if (request.is("application/json")) return request.body || {};
  return (await parseForm(request)).fields;
}

export default function createPasswordApi({ io }) {
  const router = express.Router();
  const session = (request, credentials, options = {}) =>
    openSession(credentials, {
      clientAddress: request.ip,
      device: API_DEVICE,
      ...options,
    });

  router.post(
    "/text",
    guard,
    express.json({ limit: MAX_FIELD_BYTES }),
    asyncRoute(async (request, response) => {
      const credentials = requireCredentials(request.headers.authorization);
      const fields = await readTextFields(request);
      assertSameSession(fields.sessionId, credentials);
      if (typeof fields.text !== "string" || !fields.text) {
        throw new HttpError(
          400,
          "MISSING_TEXT",
          "Send the message in a text field"
        );
      }
      const vault = await session(request, credentials, { create: true });
      let envelope;
      try {
        envelope = await vault.sealText(fields.text);
      } catch (error) {
        if (!(error instanceof MessageTooLargeError)) throw error;
        throw new HttpError(
          413,
          "MESSAGE_TOO_LARGE",
          "This message is too long. Send it as a file instead."
        );
      }
      const message = await addTextMessage(vault.roomId, { envelope }, { io });
      response.json({ success: true, messageId: message.id });
    })
  );

  router.post(
    "/file",
    guard,
    asyncRoute(async (request, response) => {
      const credentials = requireCredentials(request.headers.authorization);
      const vault = await session(request, credentials, { create: true });
      let fileInfo;
      const { fields, file: staged } = await parseForm(request, {
        onFile: (stream, info) => {
          fileInfo = info;
          return encryptToStaging(vault.roomId, stream);
        },
      });
      if (!staged) {
        throw new HttpError(
          400,
          "MISSING_FILE",
          "No file was uploaded. Send it as -F file=@path"
        );
      }
      try {
        assertSameSession(fields.sessionId, credentials);
        const name = String(fields.name || fileInfo.filename || "file");
        if (name.length > 1024) {
          throw new HttpError(
            400,
            "INVALID_FILENAME",
            "The file name is too long"
          );
        }
        const message = await publishStaged(
          vault,
          staged,
          { name, mime: fileInfo.mimeType || "" },
          { io }
        );
        response.json({
          success: true,
          messageId: message.id,
          fileId: staged.uploadId,
          url: fileUrl(originOf(request), staged.uploadId),
        });
      } catch (error) {
        await discardStaging(staged);
        throw error;
      }
    })
  );

  // Resumable uploads, for files too large to send in one request:
  //   POST  /uploads        {"name", "size"}   -> {uploadId, offset: 0, url}
  //   GET   /uploads/:id                       -> {offset, size, completed}
  //   PATCH /uploads/:id    Upload-Offset: N, body = bytes from N onwards
  router.post(
    "/uploads",
    guard,
    express.json({ limit: "64kb" }),
    asyncRoute(async (request, response) => {
      const credentials = requireCredentials(request.headers.authorization);
      const { name, size, mime = "" } = request.body || {};
      if (typeof name !== "string" || !name || name.length > 1024) {
        throw new HttpError(
          400,
          "INVALID_FILENAME",
          "Send the file name as name"
        );
      }
      if (!Number.isSafeInteger(size) || size < 0) {
        throw new HttpError(
          400,
          "INVALID_FILE_SIZE",
          "Send the file size in bytes as size"
        );
      }
      const vault = await session(request, credentials, { create: true });
      const upload = await startResumableUpload(vault, {
        name,
        size,
        mime: String(mime),
      });
      response.status(201).json({
        ...upload,
        url: new URL(`/uploads/${upload.uploadId}`, originOf(request)).href,
      });
    })
  );

  router.get(
    "/uploads/:uploadId",
    guard,
    asyncRoute(async (request, response) => {
      const credentials = requireCredentials(request.headers.authorization);
      const vault = await session(request, credentials);
      response.json(
        await resumableStatus(vault, request.params.uploadId, originOf(request))
      );
    })
  );

  router.patch(
    "/uploads/:uploadId",
    guard,
    asyncRoute(async (request, response) => {
      const credentials = requireCredentials(request.headers.authorization);
      const offset = Number(request.headers["upload-offset"]);
      if (!Number.isSafeInteger(offset) || offset < 0) {
        throw new HttpError(
          400,
          "INVALID_OFFSET",
          "Send the byte offset as an Upload-Offset header"
        );
      }
      const vault = await session(request, credentials);
      const { offset: reached, message } = await appendToUpload(
        vault,
        request.params.uploadId,
        offset,
        request,
        { io }
      );
      const fileId = request.params.uploadId;
      response.json(
        message
          ? {
              success: true,
              completed: true,
              messageId: message.id,
              fileId,
              url: fileUrl(originOf(request), fileId),
            }
          : { success: true, completed: false, offset: reached }
      );
    })
  );

  router.get(
    "/sessions/:sessionId/history",
    guard,
    asyncRoute(async (request, response) => {
      const credentials = requireCredentials(request.headers.authorization);
      assertSameSession(request.params.sessionId, credentials);
      const vault = await session(request, credentials);
      const records = await listMessages(vault.roomId);
      const messages = await Promise.all(
        records.map((record) => vault.openRecord(record))
      );
      response.json(
        messages.map((message) => describeMessage(message, originOf(request)))
      );
    })
  );

  router.delete(
    "/sessions/:sessionId/messages/:messageId",
    guard,
    asyncRoute(async (request, response) => {
      const credentials = requireCredentials(request.headers.authorization);
      assertSameSession(request.params.sessionId, credentials);
      const messageId = Number(request.params.messageId);
      if (
        !/^[1-9]\d*$/.test(request.params.messageId) ||
        !Number.isSafeInteger(messageId)
      ) {
        throw new HttpError(400, "INVALID_MESSAGE_ID", "Invalid message ID");
      }
      const vault = await session(request, credentials);
      if (!(await deleteMessage(vault.roomId, messageId, { io }))) {
        throw new HttpError(
          404,
          "MESSAGE_NOT_FOUND",
          "Message not found in this session"
        );
      }
      response.json({
        success: true,
        sessionId: credentials.sessionId,
        messageId,
      });
    })
  );

  router.delete(
    "/sessions/:sessionId/history",
    guard,
    asyncRoute(async (request, response) => {
      const credentials = requireCredentials(request.headers.authorization);
      assertSameSession(request.params.sessionId, credentials);
      const vault = await session(request, credentials);
      await clearRoom(vault.roomId, { io });
      response.json({ success: true });
    })
  );

  router.get(
    "/attachments/:fileId",
    guard,
    asyncRoute(async (request, response) => {
      const credentials = requireCredentials(request.headers.authorization);
      const vault = await session(request, credentials);
      await sendFile(vault, request.params.fileId, request, response, {
        download: request.query.download === "1",
      });
    })
  );

  return router;
}
