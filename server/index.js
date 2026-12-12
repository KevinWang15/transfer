import cors from "cors";
import express from "express";
import proxyaddr from "proxy-addr";
import fs from "fs";
import http from "http";
import path from "path";
import { fileURLToPath } from "url";
import { Server as SocketIOServer } from "socket.io";

import config from "./config.js";
import "./database.js";
import createPasswordApi from "./routes/passwordApi.js";
import { createTransferMcpHandler } from "./services/McpService.js";
import { startStorage, stopStorage } from "./storage/index.js";
import {
  addTextMessage,
  clearRoom,
  deleteMessage,
  listMessages,
  roomChannel,
  startPeriodicPrune,
} from "./services/MessageService.js";
import {
  authenticate,
  bearerToken,
  createRoom,
  findRoom,
  publicRoom,
  requireRoom,
} from "./services/RoomService.js";
import {
  assertNoPasswordInQuery,
  parseBasicCredentials,
} from "./services/PasswordAccess.js";
import {
  completeUpload,
  initializeUpload,
  sendBlob,
  startPeriodicUploadCleanup,
  storeChunk,
} from "./services/UploadService.js";
import { asyncRoute, errorHandler, HttpError } from "./utils/httpError.js";
import { siteUrl } from "./utils/siteUrl.js";

const { basePath } = config;
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", config.trustProxy);

const httpServer = http.createServer(app);
// A single command-line upload of a 10 GB file can take far longer than
// Node's default 5-minute limit for receiving a request. Headers must still
// arrive within headersTimeout (60 s), which guards against stalled clients.
httpServer.requestTimeout = 0;
// Requests are authorized by bearer tokens, never cookies. Cross-origin
// access is limited to ALLOWED_ORIGINS (such as the development UI) so other
// sites' pages can't send guesses from a visitor's browser.
const corsOrigins = config.allowedOrigins.length
  ? config.allowedOrigins
  : false;
const io = new SocketIOServer(httpServer, {
  path: `${basePath}/socket.io/`,
  cors: { origin: corsOrigins, credentials: false },
  maxHttpBufferSize: 64 * 1024,
});

// Everything the app serves, mounted at BASE_PATH.
const site = express.Router();

// MCP for AI agents. Like the command-line API, it is authorized with the
// session password as HTTP Basic credentials (see PasswordAccess.js).
const mcp = createTransferMcpHandler({ getIo: () => io });
httpServer.on("close", () => void mcp.close());
site.all("/mcp", (request, response) => {
  const reject = (status, message) =>
    response.status(status).json({
      jsonrpc: "2.0",
      error: { code: -32000, message },
      id: null,
    });
  if (request.headers.origin) {
    reject(403, "Browser origins are not allowed");
    return;
  }
  try {
    assertNoPasswordInQuery(request.query);
  } catch (error) {
    reject(error.status, error.message);
    return;
  }
  if (!parseBasicCredentials(request.headers.authorization)) {
    reject(
      401,
      "Configure the session ID and password as HTTP Basic credentials (Authorization: Basic base64(sessionId:password))"
    );
    return;
  }
  request.auth = {
    token: "",
    clientId: "transfer",
    scopes: [],
    extra: {
      clientAddress: request.ip,
      baseUrl: siteUrl(request),
    },
  };
  void mcp.handle(request, response);
});

const api = express.Router();
api.use(cors({ origin: corsOrigins, maxAge: 600 }));
api.use(express.json({ limit: "1mb" }));
api.use((request, response, next) => {
  response.set("Cache-Control", "no-store");
  next();
});

api.get("/config", (request, response) => {
  response.json({
    retention: {
      maxMessages: config.retention.maxMessages,
      ttl: config.retention.ttl,
      emptySessionTtl: config.retention.emptySessionTtl,
    },
    uploads: {
      chunkSize: config.uploads.chunkSize,
      maxChunkSize: Math.max(
        config.uploads.chunkSize,
        config.uploads.maxChunkSize
      ),
      concurrency: config.uploads.concurrency,
    },
  });
});

api.get(
  "/rooms/:roomId",
  asyncRoute(async (request, response) => {
    response.json(publicRoom(await findRoom(request.params.roomId)));
  })
);

api.put(
  "/rooms/:roomId",
  asyncRoute(async (request, response) => {
    const room = await createRoom(request.params.roomId, {
      salt: request.body?.salt,
      kdf: request.body?.kdf,
      token: bearerToken(request.headers.authorization),
    });
    response.status(201).json(room);
  })
);

api.get(
  "/rooms/:roomId/messages",
  requireRoom,
  asyncRoute(async (request, response) => {
    response.json({ messages: await listMessages(request.room.id) });
  })
);

api.post(
  "/rooms/:roomId/messages",
  requireRoom,
  asyncRoute(async (request, response) => {
    const message = await addTextMessage(
      request.room.id,
      {
        clientId: request.body?.clientId,
        envelope: request.body?.envelope,
      },
      { io }
    );
    response.status(201).json({ message });
  })
);

api.delete(
  "/rooms/:roomId/messages",
  requireRoom,
  asyncRoute(async (request, response) => {
    await clearRoom(request.room.id, { io });
    response.json({ success: true });
  })
);

api.delete(
  "/rooms/:roomId/messages/:messageId",
  requireRoom,
  asyncRoute(async (request, response) => {
    const messageId = Number(request.params.messageId);
    if (
      !/^[1-9]\d*$/.test(request.params.messageId) ||
      !Number.isSafeInteger(messageId)
    ) {
      throw new HttpError(400, "INVALID_MESSAGE_ID", "Invalid message ID");
    }
    if (!(await deleteMessage(request.room.id, messageId, { io }))) {
      throw new HttpError(404, "MESSAGE_NOT_FOUND", "Message was not found");
    }
    response.json({ success: true, id: messageId });
  })
);

api.post(
  "/rooms/:roomId/uploads",
  requireRoom,
  asyncRoute(async (request, response) => {
    response.json(await initializeUpload(request.room.id, request.body));
  })
);

api.put(
  "/rooms/:roomId/uploads/:uploadId/chunks/:index",
  requireRoom,
  asyncRoute(async (request, response) => {
    const index = /^\d{1,6}$/.test(request.params.index)
      ? Number(request.params.index)
      : -1;
    response.json(
      await storeChunk(request.room.id, request.params.uploadId, index, request)
    );
  })
);

api.post(
  "/rooms/:roomId/uploads/:uploadId/complete",
  requireRoom,
  asyncRoute(async (request, response) => {
    response.json(
      await completeUpload(
        request.room.id,
        request.params.uploadId,
        request.body,
        { io }
      )
    );
  })
);

api.get(
  "/rooms/:roomId/files/:blobId",
  requireRoom,
  asyncRoute(async (request, response) => {
    await sendBlob(request.room.id, request.params.blobId, request, response);
  })
);

api.use((request, response) => {
  response.status(404).json({ error: "Not found", code: "NOT_FOUND" });
});
api.use(errorHandler);

site.use("/api", api);

// The command-line API (POST /text, POST /file, /sessions/..., /attachments/...).
site.use(createPasswordApi({ io }), errorHandler);

// The production frontend. The development UI is served by react-scripts.
const frontendRoot = fileURLToPath(new URL("./frontend", import.meta.url));
const securityHeaders = {
  "Content-Security-Policy": [
    "default-src 'self'",
    // Ionicons injects component styles at runtime.
    "style-src 'self' 'unsafe-inline'",
    // Decrypted previews are blob URLs; QR codes are data URLs.
    "img-src 'self' blob: data:",
    // Ionicons loads its bundled SVG icons from data URLs.
    "connect-src 'self' data:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; "),
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};
site.use((request, response, next) => {
  response.set(securityHeaders);
  next();
});
// Handled by the download service worker. Reaching the server means the
// worker was not active, so answer without booting the app in a hidden frame.
site.get("/__transfer/download/*", (request, response) => {
  response.status(404).type("text").send("Download link expired.");
});
if (fs.existsSync(frontendRoot)) {
  site.use(
    express.static(frontendRoot, {
      index: false,
      setHeaders(response, file) {
        if (path.basename(file) === "download-worker.js") {
          response.set("Cache-Control", "no-cache");
        }
      },
    })
  );
  site.get("*", (request, response) => {
    response.set("Cache-Control", "no-cache");
    response.sendFile(path.join(frontendRoot, "index.html"));
  });
} else {
  site.get("/", (request, response) => {
    response
      .type("text")
      .send(
        "Transfer API is running. Start the development UI on port 3000, or run `npm run build` to serve the production UI here."
      );
  });
}

if (basePath) {
  // "/transfer" becomes "/transfer/", so pages are inside the download
  // service worker's scope.
  app.use((request, response, next) => {
    if (request.path !== basePath) return next();
    response.redirect(
      301,
      `${basePath}/${request.originalUrl.slice(request.path.length)}`
    );
  });
}
app.use(basePath || "/", site);

// The same client address Express computes for HTTP requests (request.ip),
// honoring TRUST_PROXY.
function socketAddress(socket) {
  return proxyaddr(socket.request, app.get("trust proxy fn"));
}

io.use((socket, next) => {
  const { roomId, token } = socket.handshake.auth || {};
  authenticate(
    roomId,
    typeof token === "string" ? token : null,
    socketAddress(socket)
  )
    .then((room) => {
      socket.data.roomId = room.id;
      next();
    })
    .catch((error) => {
      const failure = new Error(
        error instanceof HttpError ? error.message : "Connection refused"
      );
      failure.data = {
        code: error instanceof HttpError ? error.code : "INTERNAL_ERROR",
        status: error instanceof HttpError ? error.status : 500,
      };
      next(failure);
    });
});

io.on("connection", (socket) => {
  socket.join(roomChannel(socket.data.roomId));
});

await startStorage();
startPeriodicPrune({ getIo: () => io });
startPeriodicUploadCleanup();

httpServer.listen(config.port, () => {
  console.log(
    `server listening on port ${config.port} at ${basePath || "/"} (${
      config.storage.backend
    } storage)`
  );
});

// Stops taking requests, then (with S3) syncs once more so a clean shutdown
// loses nothing. Allow it time: `docker stop --time 60`, for example.
let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  io.close();
  httpServer.close();
  try {
    await stopStorage();
  } catch (error) {
    console.error("final storage sync failed", error?.stack || error);
  }
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
