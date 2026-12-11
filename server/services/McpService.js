// Streamable HTTP MCP endpoint. Each HTTP request carries the session ID and
// password as HTTP Basic credentials, so tools act on that one session.
// Credentials are never tool arguments: those end up in agent transcripts.
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";

import { MessageTooLargeError } from "../../src/crypto/envelope.js";
import { HttpError } from "../utils/httpError.js";
import {
  addTextMessage,
  clearRoom,
  deleteMessage,
  listMessages,
} from "./MessageService.js";
import {
  describeMessage,
  MCP_DEVICE,
  openSession,
  parseBasicCredentials,
} from "./PasswordAccess.js";
import { readFile, storeFile } from "./PlaintextFiles.js";

const MAX_MCP_FILE_BYTES = 10 * 1024 * 1024;

function toolResult(value) {
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    structuredContent: value,
  };
}

function toolError(message) {
  return { content: [{ type: "text", text: message }], isError: true };
}

function createTransferMcpServer({ credentials, clientAddress, baseUrl, io }) {
  const server = new McpServer({ name: "transfer", version: "2.0.0" });
  const session = (create = false) =>
    openSession(credentials, { clientAddress, device: MCP_DEVICE, create });

  // Expected failures (wrong password, missing message) become tool errors
  // the agent can read; anything else is a server error.
  const tool = (name, config, handler) =>
    server.registerTool(name, config, async (args) => {
      try {
        return toolResult(await handler(args));
      } catch (error) {
        if (error instanceof HttpError) return toolError(error.message);
        if (error instanceof MessageTooLargeError) {
          return toolError("This message is too long. Upload it as a file.");
        }
        throw error;
      }
    });

  tool(
    "send_text",
    {
      title: "Send text",
      description:
        "Send a text message to the Transfer session. Creates the session with the configured password if it doesn't exist yet.",
      inputSchema: z.object({
        text: z
          .string()
          .min(1)
          .max(64 * 1024)
          .describe("Text message to send"),
      }),
      annotations: { destructiveHint: false, idempotentHint: false },
    },
    async ({ text }) => {
      const vault = await session(true);
      const envelope = await vault.sealText(text);
      const message = await addTextMessage(vault.roomId, { envelope }, { io });
      return { success: true, messageId: message.id };
    }
  );

  tool(
    "upload_file",
    {
      title: "Upload file",
      description:
        "Upload a file of up to 10 MiB to the Transfer session from base64-encoded content.",
      inputSchema: z.object({
        filename: z.string().min(1).max(1024),
        contentBase64: z
          .base64()
          .max(Math.ceil((MAX_MCP_FILE_BYTES * 4) / 3) + 4)
          .describe("Base64-encoded file contents"),
      }),
      annotations: { destructiveHint: false, idempotentHint: false },
    },
    async ({ filename, contentBase64 }) => {
      const contents = Buffer.from(contentBase64, "base64");
      if (contents.length > MAX_MCP_FILE_BYTES) {
        throw new HttpError(
          413,
          "FILE_TOO_LARGE",
          "Files are limited to 10 MiB through MCP"
        );
      }
      const vault = await session(true);
      const message = await storeFile(
        vault,
        [contents],
        { name: filename, mime: "" },
        { io }
      );
      const { data } = describeMessage(
        await vault.openRecord(message),
        baseUrl
      );
      return {
        success: true,
        messageId: message.id,
        fileId: data.fileId,
        url: data.url,
      };
    }
  );

  tool(
    "get_session_history",
    {
      title: "Get session history",
      description:
        "List the retained messages in the Transfer session, decrypted. File messages include a fileId for download_file.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async () => {
      const vault = await session();
      const records = await listMessages(vault.roomId);
      const messages = await Promise.all(
        records.map((record) => vault.openRecord(record))
      );
      return {
        sessionId: credentials.sessionId,
        messages: messages.map((message) => describeMessage(message, baseUrl)),
      };
    }
  );

  tool(
    "download_file",
    {
      title: "Download file",
      description:
        "Download and decrypt a file of up to 10 MiB from the Transfer session. Get file IDs from get_session_history.",
      inputSchema: z.object({ fileId: z.uuid() }),
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ fileId }) => {
      const vault = await session();
      const { data, contents } = await readFile(vault, fileId, {
        maxBytes: MAX_MCP_FILE_BYTES,
      });
      return {
        filename: data.filename,
        size: data.size,
        mime: data.mime,
        contentBase64: contents.toString("base64"),
      };
    }
  );

  tool(
    "delete_message",
    {
      title: "Delete message",
      description:
        "Permanently delete one message, and its file if it has one, from the Transfer session. Get message IDs from get_session_history.",
      inputSchema: z.object({
        messageId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      }),
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    async ({ messageId }) => {
      const vault = await session();
      if (!(await deleteMessage(vault.roomId, messageId, { io }))) {
        throw new HttpError(
          404,
          "MESSAGE_NOT_FOUND",
          "Message not found in this session"
        );
      }
      return { success: true, sessionId: credentials.sessionId, messageId };
    }
  );

  tool(
    "clear_session",
    {
      title: "Clear session",
      description:
        "Permanently delete every message and file in the Transfer session.",
      inputSchema: z.object({}),
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    async () => {
      const vault = await session();
      await clearRoom(vault.roomId, { io });
      return { success: true, sessionId: credentials.sessionId };
    }
  );

  return server;
}

export function createTransferMcpHandler({ getIo }) {
  const handler = createMcpHandler(({ requestInfo, authInfo }) =>
    createTransferMcpServer({
      credentials: parseBasicCredentials(
        requestInfo.headers.get("authorization")
      ),
      clientAddress: authInfo.extra.clientAddress,
      baseUrl: authInfo.extra.baseUrl,
      io: getIo(),
    })
  );
  const nodeHandler = toNodeHandler(handler, {
    onerror: (error) =>
      console.error("MCP request failed", error?.stack || String(error)),
  });
  return {
    close: () => handler.close(),
    handle: (request, response) => nodeHandler(request, response),
  };
}
