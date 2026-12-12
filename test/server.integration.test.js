import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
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
import { readAllFiles, startServer } from "./support/server.js";
const parameters = {
  salt: bytesToBase64Url(new Uint8Array(16).fill(3)),
  kdf: { name: "PBKDF2", hash: "SHA-256", iterations: 100000 },
};
const SECRET_TEXT = "PLAINTEXT-CANARY-hunter2";
const SECRET_NAME = "CANARY-quarterly-report.pdf";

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

function connect(base, auth, extraHeaders) {
  const socket = io(base, {
    auth,
    extraHeaders,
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
        { ...file, index, final: index === 2 }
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

  // Encrypted downloads resume from any byte offset.
  const whole = Buffer.from(
    await (
      await fetch(`${server.base}/api/rooms/${roomId}/files/${uploadId}`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).arrayBuffer()
  );
  const resumeAt = chunkSize + CHUNK_OVERHEAD_BYTES + 17;
  const rest = await fetch(
    `${server.base}/api/rooms/${roomId}/files/${uploadId}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        Range: `bytes=${resumeAt}-`,
      },
    }
  );
  assert.equal(rest.status, 206);
  assert.deepEqual(
    Buffer.from(await rest.arrayBuffer()),
    whole.subarray(resumeAt)
  );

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

  // Files are stored as their chunks, never merged.
  const chunkDirectory = path.join(server.dataDir, "chunks", uploadId);
  assert.deepEqual((await fs.readdir(chunkDirectory)).sort(), ["0", "1", "2"]);
  assert.equal(
    (await api("DELETE", `rooms/${roomId}/messages/${message.id}`, { token }))
      .status,
    200
  );
  await assert.rejects(fs.access(chunkDirectory));
});

test("repeated wrong passwords are rate limited and messages expire by age", async (t) => {
  const server = await startServer({
    AUTH_MAX_FAILURES: "3",
    MESSAGE_RETENTION_SECONDS: "6",
    MESSAGE_PRUNE_INTERVAL_SECONDS: "1",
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

  // Every message is kept until it's older than the retention time; there
  // is no limit on how many a session holds.
  const other = await createSession(api, "limits-room-2");
  const history = async () =>
    (await api("GET", `rooms/${other.roomId}/messages`, { token: other.token }))
      .data.messages;
  for (let index = 0; index < 150; index += 1) {
    const posted = await api("POST", `rooms/${other.roomId}/messages`, {
      token: other.token,
      json: {
        clientId: `message-${index}-abc`,
        envelope: await sealMessage(other.messageKey, other.roomId, { index }),
      },
    });
    assert.equal(posted.status, 201);
  }
  const kept = await history();
  assert.equal(kept.length, 150);
  assert.equal(
    (await openMessage(other.messageKey, other.roomId, kept[0].envelope)).index,
    0,
    "the oldest is still there"
  );
  const deadline = Date.now() + 15000;
  while ((await history()).length) {
    assert.ok(Date.now() < deadline, "expired messages are deleted");
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  assert.ok(messageKey);
});

test("only real guesses count, concurrently, per client behind a proxy", async (t) => {
  const server = await startServer({
    AUTH_MAX_FAILURES: "3",
    TRUST_PROXY: "1",
  });
  t.after(() => server.close());
  const api = client(server.base);
  const { roomId, token } = await createSession(api, "limiter-room");
  const wrong = await deriveSessionKeys("not the password", parameters);

  // Requests without credentials (such as image tags on another site) are
  // refused but don't count toward the limit.
  for (let attempt = 0; attempt < 6; attempt += 1) {
    assert.equal((await api("GET", `rooms/${roomId}/messages`)).status, 401);
  }
  assert.equal(
    (await api("GET", `rooms/${roomId}/messages`, { token })).status,
    200
  );

  // A burst of concurrent wrong guesses can't exceed the limit, and a forged
  // left-hand X-Forwarded-For entry doesn't give each one a fresh budget: the
  // client is the address the trusted proxy appended.
  const results = await Promise.all(
    Array.from({ length: 12 }, (_, index) =>
      api("GET", `rooms/${roomId}/messages`, {
        token: wrong.token,
        headers: { "X-Forwarded-For": `10.0.0.${index}, 203.0.113.7` },
      })
    )
  );
  const statuses = results.map((result) => result.status);
  assert.equal(statuses.filter((status) => status === 401).length, 3);
  assert.equal(statuses.filter((status) => status === 429).length, 9);

  await assert.rejects(
    connect(
      server.base,
      { roomId, token: wrong.token },
      {
        "X-Forwarded-For": "10.9.9.9, 203.0.113.7",
      }
    ),
    (error) => error.data?.code === "TOO_MANY_ATTEMPTS"
  );
  const otherClient = await connect(
    server.base,
    { roomId, token },
    {
      "X-Forwarded-For": "198.51.100.4",
    }
  );
  otherClient.close();
});

test("empty sessions are deleted after their own idle time, leaving no record", async (t) => {
  const server = await startServer({
    EMPTY_SESSION_TTL_SECONDS: "2",
    MESSAGE_PRUNE_INTERVAL_SECONDS: "1",
  });
  t.after(() => server.close());
  const api = client(server.base);
  assert.equal((await api("GET", "config")).data.retention.emptySessionTtl, 2);

  const empty = await createSession(api, "idle-empty-session");
  const used = await createSession(api, "idle-used-session");
  const envelope = await sealMessage(used.messageKey, used.roomId, {
    type: "text",
    text: "kept",
  });
  assert.equal(
    (
      await api("POST", `rooms/${used.roomId}/messages`, {
        token: used.token,
        json: { clientId: "kept-message-1", envelope },
      })
    ).status,
    201
  );

  const deadline = Date.now() + 15000;
  while ((await api("GET", `rooms/${empty.roomId}`)).data.exists) {
    assert.ok(Date.now() < deadline, "the empty session is deleted");
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  // Exactly what a session that never existed looks like.
  assert.deepEqual((await api("GET", `rooms/${empty.roomId}`)).data, {
    exists: false,
  });
  assert.deepEqual(
    (await api("GET", `rooms/${empty.roomId}/messages`, { token: empty.token }))
      .data.code,
    "ROOM_NOT_FOUND"
  );
  assert.equal((await api("GET", `rooms/${used.roomId}`)).data.exists, true);
  // The same ID can be set up again.
  await createSession(api, "idle-empty-session");
});
