import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { io } from "socket.io-client";

import { bytesToBase64Url } from "../src/crypto/encoding.js";
import { openMessage, sealMessage } from "../src/crypto/envelope.js";
import {
  createFileKey,
  decryptStream,
  encryptChunk,
  importFileKey,
} from "../src/crypto/fileCrypto.js";
import { deriveSessionKeys, roomIdForSession } from "../src/crypto/keys.js";
import { CHUNK_OVERHEAD_BYTES, SOCKET_EVENTS } from "../src/shared/protocol.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const parameters = {
  salt: bytesToBase64Url(new Uint8Array(16).fill(3)),
  kdf: { name: "PBKDF2", hash: "SHA-256", iterations: 100000 },
};
const SECRET_TEXT = "PLAINTEXT-CANARY-hunter2";
const SECRET_NAME = "CANARY-quarterly-report.pdf";

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function startServer(env = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "transfer-test-"));
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(root, "server/index.js")], {
    cwd: dataDir,
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(output)), 15000);
    const poll = setInterval(() => {
      if (output.includes("server listening")) {
        clearInterval(poll);
        clearTimeout(timer);
        resolve();
      }
    }, 20);
    child.once("exit", (code) => {
      clearInterval(poll);
      reject(new Error(`server exited (${code}):\n${output}`));
    });
  });
  const base = `http://127.0.0.1:${port}`;
  return {
    base,
    dataDir,
    async close() {
      child.kill("SIGTERM");
      await new Promise((resolve) => child.once("exit", resolve));
      await fs.rm(dataDir, { recursive: true, force: true });
    },
  };
}

function client(base) {
  return async (method, route, { token, json, body, headers = {} } = {}) => {
    const response = await fetch(`${base}/api/${route}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(json ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: json ? JSON.stringify(json) : body,
    });
    const text = await response.text();
    let data = text;
    try {
      data = JSON.parse(text);
    } catch {}
    return { status: response.status, data, headers: response.headers };
  };
}

async function createSession(api, name, password = "correct horse battery") {
  const roomId = await roomIdForSession(name);
  const keys = await deriveSessionKeys(password, parameters);
  const created = await api("PUT", `rooms/${roomId}`, {
    token: keys.token,
    json: parameters,
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  return { roomId, ...keys };
}

async function readAllFiles(directory) {
  const contents = [];
  for (const entry of await fs.readdir(directory, {
    withFileTypes: true,
    recursive: true,
  })) {
    if (entry.isFile()) {
      contents.push(await fs.readFile(path.join(entry.parentPath, entry.name)));
    }
  }
  return Buffer.concat(contents);
}

function connect(base, auth) {
  const socket = io(base, {
    auth,
    transports: ["websocket"],
    reconnection: false,
  });
  return new Promise((resolve, reject) => {
    socket.once("connect", () => resolve(socket));
    socket.once("connect_error", (error) => {
      socket.close();
      reject(error);
    });
  });
}

function nextEvent(socket, event) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ${event}`)), 5000);
    socket.once(event, (payload) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

test("sessions require the password and the server stores only ciphertext", async (t) => {
  const server = await startServer();
  t.after(() => server.close());
  const api = client(server.base);
  const roomId = await roomIdForSession("integration-room");
  const keys = await deriveSessionKeys("correct horse battery", parameters);
  const wrong = await deriveSessionKeys("wrong password", parameters);

  assert.deepEqual((await api("GET", `rooms/${roomId}`)).data, {
    exists: false,
  });
  assert.equal((await api("GET", "rooms/not-a-room")).status, 400);
  assert.equal(
    (await api("GET", `rooms/${roomId}/messages`, { token: keys.token }))
      .status,
    404
  );

  assert.equal(
    (await api("PUT", `rooms/${roomId}`, { json: parameters })).status,
    401,
    "creating a session requires a key"
  );
  assert.equal(
    (
      await api("PUT", `rooms/${roomId}`, {
        token: keys.token,
        json: { ...parameters, kdf: { ...parameters.kdf, iterations: 1 } },
      })
    ).status,
    400
  );
  assert.equal(
    (
      await api("PUT", `rooms/${roomId}`, {
        token: keys.token,
        json: parameters,
      })
    ).status,
    201
  );
  const claimed = await api("PUT", `rooms/${roomId}`, {
    token: wrong.token,
    json: parameters,
  });
  assert.equal(claimed.status, 409, "an existing password cannot be replaced");
  assert.deepEqual((await api("GET", `rooms/${roomId}`)).data, {
    exists: true,
    ...parameters,
  });

  assert.equal((await api("GET", `rooms/${roomId}/messages`)).status, 401);
  const rejected = await api("GET", `rooms/${roomId}/messages`, {
    token: wrong.token,
  });
  assert.equal(rejected.status, 401);
  assert.equal(rejected.data.code, "INCORRECT_PASSWORD");
  assert.deepEqual(
    (await api("GET", `rooms/${roomId}/messages`, { token: keys.token })).data,
    { messages: [] }
  );

  await assert.rejects(
    connect(server.base, { roomId, token: wrong.token }),
    (error) => error.data?.code === "INCORRECT_PASSWORD"
  );
  const socket = await connect(server.base, { roomId, token: keys.token });
  t.after(() => socket.close());

  const envelope = await sealMessage(keys.messageKey, roomId, {
    type: "text",
    text: SECRET_TEXT,
  });
  const created = nextEvent(socket, SOCKET_EVENTS.messageCreated);
  const posted = await api("POST", `rooms/${roomId}/messages`, {
    token: keys.token,
    json: { clientId: "client-message-1", envelope },
  });
  assert.equal(posted.status, 201);
  assert.equal((await created).id, posted.data.message.id);
  assert.equal(
    (
      await api("POST", `rooms/${roomId}/messages`, {
        token: keys.token,
        json: { clientId: "client-message-1", envelope },
      })
    ).data.message.id,
    posted.data.message.id,
    "a retried send stores one message"
  );
  assert.equal(
    (
      await api("POST", `rooms/${roomId}/messages`, {
        token: wrong.token,
        json: { clientId: "client-message-2", envelope },
      })
    ).status,
    401
  );
  assert.equal(
    (
      await api("POST", `rooms/${roomId}/messages`, {
        token: keys.token,
        json: { envelope: "not base64!" },
      })
    ).status,
    400
  );

  const history = (
    await api("GET", `rooms/${roomId}/messages`, { token: keys.token })
  ).data.messages;
  assert.equal(history.length, 1);
  assert.deepEqual(
    await openMessage(keys.messageKey, roomId, history[0].envelope),
    { type: "text", text: SECRET_TEXT }
  );

  const stored = await readAllFiles(server.dataDir);
  assert.ok(stored.length > 0);
  assert.equal(stored.includes(SECRET_TEXT), false, "no plaintext at rest");
  assert.equal(
    stored.includes("integration-room"),
    false,
    "no session name at rest"
  );
  assert.equal(stored.includes(keys.token), false, "no access token at rest");

  const deleted = nextEvent(socket, SOCKET_EVENTS.messageDeleted);
  assert.equal(
    (
      await api(
        "DELETE",
        `rooms/${roomId}/messages/${posted.data.message.id}`,
        {
          token: wrong.token,
        }
      )
    ).status,
    401
  );
  assert.equal(
    (
      await api(
        "DELETE",
        `rooms/${roomId}/messages/${posted.data.message.id}`,
        {
          token: keys.token,
        }
      )
    ).status,
    200
  );
  assert.deepEqual(await deleted, { id: posted.data.message.id });
  assert.equal(
    (
      await api(
        "DELETE",
        `rooms/${roomId}/messages/${posted.data.message.id}`,
        {
          token: keys.token,
        }
      )
    ).status,
    404
  );

  const cleared = nextEvent(socket, SOCKET_EVENTS.roomCleared);
  assert.equal(
    (await api("DELETE", `rooms/${roomId}/messages`, { token: keys.token }))
      .status,
    200
  );
  await cleared;
  assert.equal((await api("GET", "unknown")).status, 404);
});

test("encrypted chunked uploads assemble, download, and delete", async (t) => {
  const server = await startServer();
  t.after(() => server.close());
  const api = client(server.base);
  const session = await createSession(api, "upload-room");
  const other = await createSession(api, "other-room", "a different password");
  const { roomId, token } = session;

  const chunkSize = 64 * 1024;
  const original = Buffer.alloc(chunkSize * 2 + 500);
  for (let index = 0; index < original.length; index += 1) {
    original[index] = index % 251;
  }
  Buffer.from(SECRET_TEXT).copy(original, 1000);
  const uploadId = crypto.randomUUID();
  const file = {
    uploadId,
    chunkSize,
    totalChunks: 3,
    size: original.length,
  };
  const fileKey = createFileKey();
  const key = await importFileKey(fileKey);
  const chunks = await Promise.all(
    [0, 1, 2].map((index) =>
      encryptChunk(
        key,
        original.subarray(index * chunkSize, (index + 1) * chunkSize),
        { ...file, index }
      )
    )
  );

  const init = await api("POST", `rooms/${roomId}/uploads`, {
    token,
    json: { uploadId, chunkSize, totalChunks: 3 },
  });
  assert.equal(init.status, 200, JSON.stringify(init.data));
  assert.equal(init.data.completed, false);
  assert.equal(
    (
      await api("POST", `rooms/${roomId}/uploads`, {
        token,
        json: { uploadId, chunkSize: chunkSize * 2, totalChunks: 3 },
      })
    ).status,
    409
  );
  assert.equal(
    (
      await api("POST", `rooms/${other.roomId}/uploads`, {
        token: other.token,
        json: { uploadId, chunkSize, totalChunks: 3 },
      })
    ).status,
    409,
    "another session cannot take over the upload"
  );

  const put = (index, body, authToken = token, room = roomId) =>
    api("PUT", `rooms/${room}/uploads/${uploadId}/chunks/${index}`, {
      token: authToken,
      body,
      headers: { "Content-Type": "application/octet-stream" },
    });
  assert.equal((await put(0, chunks[0].subarray(1))).status, 400);
  assert.equal((await put(3, chunks[0])).status, 400);
  assert.equal(
    (await put(0, chunks[0], other.token, other.roomId)).status,
    404
  );
  assert.equal((await put(0, chunks[0])).status, 200);
  assert.equal((await put(2, chunks[2])).status, 200);

  const envelope = await sealMessage(session.messageKey, roomId, {
    type: "file",
    name: SECRET_NAME,
    size: original.length,
    uploadId,
    chunkSize,
    totalChunks: 3,
    key: fileKey,
  });
  const complete = () =>
    api("POST", `rooms/${roomId}/uploads/${uploadId}/complete`, {
      token,
      json: { clientId: uploadId, envelope },
    });
  const missing = await complete();
  assert.equal(missing.status, 409);
  assert.equal(missing.data.code, "MISSING_CHUNKS");

  const resumed = await api("POST", `rooms/${roomId}/uploads`, {
    token,
    json: { uploadId, chunkSize, totalChunks: 3 },
  });
  assert.equal(resumed.data.uploaded, Buffer.from([0b101]).toString("base64"));
  assert.equal((await put(1, chunks[1])).status, 200);

  const [first, second] = await Promise.all([complete(), complete()]);
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(second.data.message.id, first.data.message.id);
  const message = first.data.message;
  assert.equal(message.kind, "file");
  assert.deepEqual(message.blob, {
    id: uploadId,
    size: 3 * (chunkSize + CHUNK_OVERHEAD_BYTES),
  });
  assert.equal((await complete()).data.message.id, message.id);
  assert.equal(
    (
      await api("POST", `rooms/${roomId}/uploads`, {
        token,
        json: { uploadId, chunkSize, totalChunks: 3 },
      })
    ).data.completed,
    true
  );

  const download = await fetch(
    `${server.base}/api/rooms/${roomId}/files/${uploadId}`,
    {
      headers: { Authorization: `Bearer ${token}` },
    }
  );
  assert.equal(download.status, 200);
  assert.equal(
    download.headers.get("content-type"),
    "application/octet-stream"
  );
  const decrypted = [];
  for await (const part of decryptStream(
    download.body.getReader(),
    file,
    key
  )) {
    decrypted.push(part);
  }
  assert.deepEqual(Buffer.concat(decrypted), original);

  assert.equal(
    (
      await fetch(
        `${server.base}/api/rooms/${other.roomId}/files/${uploadId}`,
        {
          headers: { Authorization: `Bearer ${other.token}` },
        }
      )
    ).status,
    404,
    "files are only served to their own session"
  );
  assert.equal(
    (await fetch(`${server.base}/api/rooms/${roomId}/files/${uploadId}`))
      .status,
    401
  );

  const stored = await readAllFiles(server.dataDir);
  assert.equal(stored.includes(SECRET_TEXT), false);
  assert.equal(stored.includes(SECRET_NAME), false);

  const blob = path.join(server.dataDir, "blobs", uploadId);
  await fs.access(blob);
  assert.equal(
    (await api("DELETE", `rooms/${roomId}/messages/${message.id}`, { token }))
      .status,
    200
  );
  await assert.rejects(fs.access(blob));
});

test("repeated wrong passwords are rate limited and retention caps history", async (t) => {
  const server = await startServer({
    AUTH_MAX_FAILURES: "3",
    MESSAGE_RETENTION_COUNT: "2",
  });
  t.after(() => server.close());
  const api = client(server.base);
  const { roomId, token, messageKey } = await createSession(api, "limits-room");
  const wrong = await deriveSessionKeys("not the password", parameters);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    assert.equal(
      (await api("GET", `rooms/${roomId}/messages`, { token: wrong.token }))
        .status,
      401
    );
  }
  const limited = await api("GET", `rooms/${roomId}/messages`, { token });
  assert.equal(limited.status, 429);
  assert.equal(limited.data.code, "TOO_MANY_ATTEMPTS");
  assert.ok(Number(limited.headers.get("retry-after")) > 0);

  const other = await createSession(api, "limits-room-2");
  for (let index = 0; index < 3; index += 1) {
    await api("POST", `rooms/${other.roomId}/messages`, {
      token: other.token,
      json: {
        clientId: `message-${index}-abc`,
        envelope: await sealMessage(other.messageKey, other.roomId, { index }),
      },
    });
  }
  const { messages } = (
    await api("GET", `rooms/${other.roomId}/messages`, { token: other.token })
  ).data;
  assert.deepEqual(
    await Promise.all(
      messages.map(
        async (message) =>
          (
            await openMessage(other.messageKey, other.roomId, message.envelope)
          ).index
      )
    ),
    [1, 2]
  );
  assert.ok(messageKey);
});
