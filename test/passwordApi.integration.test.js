import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";

import { openMessage, sealMessage } from "../src/crypto/envelope.js";
import { decryptStream, importFileKey } from "../src/crypto/fileCrypto.js";
import { deriveSessionKeys, roomIdForSession } from "../src/crypto/keys.js";
import { readAllFiles, startServer } from "./support/server.js";

const SESSION = "api-session-1";
const PASSWORD = "PW-CANARY-7f3c9e-correct-horse";
const WRONG_PASSWORD = "PW-CANARY-wrong-91ab42";
const TEXT_CANARY = "TEXT-CANARY: deploy key is 5510";
const CHUNK_SIZE = 64 * 1024;

const basic = (sessionId, password) =>
  `Basic ${Buffer.from(`${sessionId}:${password}`).toString("base64")}`;

function patternFile(size) {
  const bytes = Buffer.alloc(size);
  for (let index = 0; index < size; index += 1)
    bytes[index] = (index * 7) % 251;
  return bytes;
}

async function call(base, method, route, { auth, body, headers = {} } = {}) {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: { ...(auth ? { Authorization: auth } : {}), ...headers },
    body,
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  let data = buffer;
  if ((response.headers.get("content-type") || "").includes("json")) {
    data = JSON.parse(buffer.toString("utf8"));
  }
  return { status: response.status, data, headers: response.headers };
}

function form(fields, file) {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) body.append(name, value);
  if (file)
    body.append(
      "file",
      new Blob([file.contents], { type: file.type }),
      file.name
    );
  return body;
}

async function mcpClient(base, auth) {
  const client = new Client({ name: "transfer-test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: auth ? { Authorization: auth } : {} },
    })
  );
  return client;
}

// Reads the session the way the browser does: with the password-derived
// token and message key, never sending the password.
async function readAsBrowser(base, sessionId, password) {
  const roomId = await roomIdForSession(sessionId);
  const room = await (await fetch(`${base}/api/rooms/${roomId}`)).json();
  const keys = await deriveSessionKeys(password, room);
  const { messages } = await (
    await fetch(`${base}/api/rooms/${roomId}/messages`, {
      headers: { Authorization: `Bearer ${keys.token}` },
    })
  ).json();
  return { roomId, keys, messages };
}

test("the command-line API and MCP work with the password and never log it", async (t) => {
  const server = await startServer({
    UPLOAD_CHUNK_SIZE_BYTES: String(CHUNK_SIZE),
  });
  t.after(() => server.close());
  const { base } = server;
  const auth = basic(SESSION, PASSWORD);

  // Credentials are required, and only in the Authorization header.
  const missing = await call(base, "POST", "/text", {
    body: form({ text: "hi" }),
  });
  assert.equal(missing.status, 401);
  assert.equal(missing.data.code, "MISSING_CREDENTIALS");
  const inUrl = await call(base, "POST", `/text?password=${PASSWORD}`, {
    auth,
    body: form({ text: "hi" }),
  });
  assert.equal(inUrl.status, 400);
  assert.equal(inUrl.data.code, "PASSWORD_IN_URL");
  const fromPage = await call(base, "POST", "/text", {
    auth,
    body: form({ text: "hi" }),
    headers: { Origin: "https://evil.example" },
  });
  assert.equal(fromPage.status, 403);
  const tooShort = await call(base, "POST", "/text", {
    auth: basic("new-session-2", "short"),
    body: form({ text: "hi" }),
  });
  assert.equal(tooShort.data.code, "PASSWORD_TOO_SHORT");
  assert.equal(
    (
      await call(base, "GET", "/sessions/no-such-session/history", {
        auth: basic("no-such-session", PASSWORD),
      })
    ).status,
    404
  );

  // Sending text creates the session; multipart, URL-encoded, and JSON work.
  const sent = await call(base, "POST", "/text", {
    auth,
    body: form({ text: TEXT_CANARY, sessionId: SESSION }),
  });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  assert.equal(sent.data.success, true);
  assert.equal(
    (
      await call(base, "POST", "/text", {
        auth,
        body: new URLSearchParams({ text: "from curl -d" }),
      })
    ).status,
    200
  );
  assert.equal(
    (
      await call(base, "POST", "/text", {
        auth,
        body: JSON.stringify({ text: "from JSON" }),
        headers: { "Content-Type": "application/json" },
      })
    ).status,
    200
  );
  const wrong = await call(base, "POST", "/text", {
    auth: basic(SESSION, WRONG_PASSWORD),
    body: form({ text: "spam" }),
  });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.data.code, "INCORRECT_PASSWORD");
  assert.equal(
    (
      await call(base, "POST", "/text", {
        auth,
        body: form({ text: "x", sessionId: "another-session" }),
      })
    ).data.code,
    "SESSION_MISMATCH"
  );

  // Files are encrypted as they stream in and decrypted on the way out.
  const original = patternFile(CHUNK_SIZE * 2 + 777);
  const uploaded = await call(base, "POST", "/file", {
    auth,
    body: form(
      { name: "dataset.bin" },
      { contents: original, name: "local.bin" }
    ),
  });
  assert.equal(uploaded.status, 200, JSON.stringify(uploaded.data));
  assert.equal(
    uploaded.data.url,
    `${base}/attachments/${uploaded.data.fileId}`
  );
  const downloaded = await call(
    base,
    "GET",
    `/attachments/${uploaded.data.fileId}`,
    { auth }
  );
  assert.equal(downloaded.status, 200);
  assert.deepEqual(downloaded.data, original);
  assert.equal(downloaded.headers.get("accept-ranges"), "bytes");

  // Ranged downloads resume anywhere, including mid-chunk and across chunks.
  for (const [rangeHeader, from, to] of [
    ["bytes=1000-70000", 1000, 70000],
    [`bytes=${CHUNK_SIZE - 5}-`, CHUNK_SIZE - 5, original.length - 1],
    ["bytes=-777", original.length - 777, original.length - 1],
  ]) {
    const ranged = await call(
      base,
      "GET",
      `/attachments/${uploaded.data.fileId}`,
      {
        auth,
        headers: { Range: rangeHeader },
      }
    );
    assert.equal(ranged.status, 206, rangeHeader);
    assert.equal(
      ranged.headers.get("content-range"),
      `bytes ${from}-${to}/${original.length}`
    );
    assert.deepEqual(ranged.data, original.subarray(from, to + 1), rangeHeader);
  }
  assert.equal(
    (
      await call(base, "GET", `/attachments/${uploaded.data.fileId}`, {
        auth,
        headers: { Range: `bytes=${original.length}-` },
      })
    ).status,
    416
  );
  assert.match(
    downloaded.headers.get("content-disposition"),
    /^attachment; filename="dataset\.bin"/
  );
  assert.equal(
    (
      await call(base, "GET", `/attachments/${uploaded.data.fileId}`, {
        auth: basic(SESSION, WRONG_PASSWORD),
      })
    ).status,
    401
  );

  const image = await call(base, "POST", "/file", {
    auth,
    body: form(
      {},
      {
        contents: Buffer.from("not really a png"),
        name: "photo.png",
        type: "image/png",
      }
    ),
  });
  const inline = await call(base, "GET", `/attachments/${image.data.fileId}`, {
    auth,
  });
  assert.equal(inline.headers.get("content-type"), "image/png");
  assert.match(inline.headers.get("content-disposition"), /^inline/);
  const forced = await call(
    base,
    "GET",
    `/attachments/${image.data.fileId}?download=1`,
    { auth }
  );
  assert.match(forced.headers.get("content-disposition"), /^attachment/);

  // History is decrypted for the API.
  const history = await call(base, "GET", `/sessions/${SESSION}/history`, {
    auth,
  });
  assert.equal(history.status, 200);
  assert.deepEqual(
    history.data.map(({ data }) => data.text ?? data.filename),
    [TEXT_CANARY, "from curl -d", "from JSON", "dataset.bin", "photo.png"]
  );
  assert.equal(history.data[0].sender, "Command line");
  assert.equal(history.data[3].data.size, original.length);

  // Browsers read what the API wrote, and the API reads what browsers write.
  const browser = await readAsBrowser(base, SESSION, PASSWORD);
  const firstText = await openMessage(
    browser.keys.messageKey,
    browser.roomId,
    browser.messages[0].envelope
  );
  assert.equal(firstText.text, TEXT_CANARY);
  const fileMessage = await openMessage(
    browser.keys.messageKey,
    browser.roomId,
    browser.messages[3].envelope
  );
  const blob = await fetch(
    `${base}/api/rooms/${browser.roomId}/files/${fileMessage.uploadId}`,
    {
      headers: { Authorization: `Bearer ${browser.keys.token}` },
    }
  );
  const parts = [];
  for await (const part of decryptStream(
    blob.body.getReader(),
    fileMessage,
    await importFileKey(fileMessage.key)
  )) {
    parts.push(part);
  }
  assert.deepEqual(Buffer.concat(parts), original);
  await fetch(`${base}/api/rooms/${browser.roomId}/messages`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${browser.keys.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      envelope: await sealMessage(browser.keys.messageKey, browser.roomId, {
        type: "text",
        text: "from the browser",
        sender: { id: "device-1", name: "Safari on iPhone" },
      }),
    }),
  });
  const withBrowser = await call(base, "GET", `/sessions/${SESSION}/history`, {
    auth,
  });
  assert.deepEqual(withBrowser.data.at(-1).data, {
    type: "text",
    text: "from the browser",
  });
  assert.equal(withBrowser.data.at(-1).sender, "Safari on iPhone");

  // MCP: same session, credentials in the HTTP header only.
  const agent = await mcpClient(base, auth);
  t.after(() => agent.close());
  const { tools } = await agent.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    "clear_session",
    "delete_message",
    "download_file",
    "get_session_history",
    "send_text",
    "upload_file",
  ]);
  for (const tool of tools) {
    assert.equal(JSON.stringify(tool.inputSchema).includes("password"), false);
  }
  const mcpText = await agent.callTool({
    name: "send_text",
    arguments: { text: "from an agent" },
  });
  assert.equal(mcpText.isError, undefined, JSON.stringify(mcpText));
  const mcpUpload = await agent.callTool({
    name: "upload_file",
    arguments: {
      filename: "notes.txt",
      contentBase64: Buffer.from("agent notes").toString("base64"),
    },
  });
  assert.equal(mcpUpload.structuredContent.success, true);
  const mcpHistory = await agent.callTool({
    name: "get_session_history",
    arguments: {},
  });
  const agentMessages = mcpHistory.structuredContent.messages;
  assert.equal(agentMessages.at(-1).data.filename, "notes.txt");
  assert.equal(agentMessages.at(-1).sender, "MCP");
  const mcpDownload = await agent.callTool({
    name: "download_file",
    arguments: { fileId: uploaded.data.fileId },
  });
  assert.deepEqual(
    Buffer.from(mcpDownload.structuredContent.contentBase64, "base64"),
    original
  );
  const mcpDelete = await agent.callTool({
    name: "delete_message",
    arguments: { messageId: agentMessages.at(-1).id },
  });
  assert.equal(mcpDelete.structuredContent.success, true);

  const intruder = await mcpClient(base, basic(SESSION, WRONG_PASSWORD));
  t.after(() => intruder.close());
  const refused = await intruder.callTool({
    name: "get_session_history",
    arguments: {},
  });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /Incorrect password/);
  await assert.rejects(mcpClient(base, null), /401|Basic/);

  // Deleting and clearing.
  const removed = await call(
    base,
    "DELETE",
    `/sessions/${SESSION}/messages/${sent.data.messageId}`,
    { auth }
  );
  assert.deepEqual(removed.data, {
    success: true,
    sessionId: SESSION,
    messageId: sent.data.messageId,
  });
  assert.equal(
    (
      await call(
        base,
        "DELETE",
        `/sessions/${SESSION}/messages/${sent.data.messageId}`,
        { auth }
      )
    ).status,
    404
  );

  // A failure after the response has started is logged without credentials.
  const chunkPath = path.join(server.dataDir, "chunks", image.data.fileId, "0");
  await fs.rm(chunkPath);
  await fs.mkdir(chunkPath);
  const broken = await fetch(`${base}/attachments/${image.data.fileId}`, {
    headers: { Authorization: auth },
  })
    .then((response) => response.arrayBuffer())
    .then(
      () => "completed",
      () => "cut off"
    );
  assert.equal(broken, "cut off");
  await fs.rmdir(chunkPath);

  const cleared = await agent.callTool({
    name: "clear_session",
    arguments: {},
  });
  assert.equal(cleared.structuredContent.success, true);
  assert.deepEqual(
    (await call(base, "GET", `/sessions/${SESSION}/history`, { auth })).data,
    []
  );

  // Nothing the server wrote, to its output or to disk, holds a credential.
  await new Promise((resolve) => setTimeout(resolve, 200));
  const output = server.output();
  assert.match(output, /file download failed/, "error logging was exercised");
  const secrets = [
    PASSWORD,
    WRONG_PASSWORD,
    Buffer.from(`${SESSION}:${PASSWORD}`).toString("base64"),
    Buffer.from(`${SESSION}:${WRONG_PASSWORD}`).toString("base64"),
  ];
  for (const secret of secrets) {
    assert.equal(
      output.includes(secret),
      false,
      "server output contains a credential"
    );
  }
  const stored = await readAllFiles(server.dataDir);
  for (const secret of [...secrets, TEXT_CANARY]) {
    assert.equal(
      stored.includes(secret),
      false,
      "data at rest contains a secret"
    );
  }
});

test("wrong passwords are rate limited before any key is derived", async (t) => {
  const server = await startServer({ AUTH_MAX_FAILURES: "2" });
  t.after(() => server.close());
  const auth = basic(SESSION, PASSWORD);
  const send = (credentials) =>
    call(server.base, "POST", "/text", {
      auth: credentials,
      body: form({ text: "hi" }),
    });

  assert.equal((await send(auth)).status, 200);
  assert.equal((await send(basic(SESSION, WRONG_PASSWORD))).status, 401);
  assert.equal((await send(basic(SESSION, WRONG_PASSWORD))).status, 401);
  const started = Date.now();
  const limited = await send(auth);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
  assert.ok(Date.now() - started < 150, "refused without deriving a key");
});

test("command-line uploads resume from the last whole chunk", async (t) => {
  const server = await startServer({
    UPLOAD_CHUNK_SIZE_BYTES: String(CHUNK_SIZE),
  });
  t.after(() => server.close());
  const { base } = server;
  const auth = basic("resumable-session", PASSWORD);
  const original = patternFile(CHUNK_SIZE * 3 + 4321);
  const json = (body) => ({
    auth,
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });

  const started = await call(
    base,
    "POST",
    "/uploads",
    json({ name: "big.iso", size: original.length })
  );
  assert.equal(started.status, 201, JSON.stringify(started.data));
  const { uploadId } = started.data;
  assert.equal(started.data.offset, 0);
  const patch = (offset, bytes, credentials = auth) =>
    call(base, "PATCH", `/uploads/${uploadId}`, {
      auth: credentials,
      body: bytes,
      headers: {
        "Upload-Offset": String(offset),
        "Content-Type": "application/octet-stream",
      },
    });

  // 1.5 chunks arrive; only the whole chunk counts.
  const first = await patch(0, original.subarray(0, CHUNK_SIZE * 1.5));
  assert.deepEqual(first.data, {
    success: true,
    completed: false,
    offset: CHUNK_SIZE,
  });
  const status = await call(base, "GET", `/uploads/${uploadId}`, { auth });
  assert.deepEqual(status.data, {
    uploadId,
    completed: false,
    offset: CHUNK_SIZE,
    size: original.length,
  });

  const stale = await patch(0, original.subarray(0, 10));
  assert.equal(stale.status, 409);
  assert.equal(stale.data.details.offset, CHUNK_SIZE);
  assert.equal(
    (
      await patch(
        CHUNK_SIZE,
        Buffer.alloc(1),
        basic("resumable-session", WRONG_PASSWORD)
      )
    ).status,
    401
  );
  assert.equal(
    (
      await call(base, "GET", `/uploads/${uploadId}`, {
        auth: basic("other-session", PASSWORD),
      })
    ).status,
    404,
    "another session can't see the upload"
  );
  const tooMuch = await patch(
    CHUNK_SIZE,
    Buffer.concat([original.subarray(CHUNK_SIZE), Buffer.alloc(1)])
  );
  assert.equal(tooMuch.status, 413);

  const done = await patch(
    (
      await call(base, "GET", `/uploads/${uploadId}`, { auth })
    ).data.offset,
    original.subarray(
      (
        await call(base, "GET", `/uploads/${uploadId}`, { auth })
      ).data.offset
    )
  );
  assert.equal(done.data.completed, true, JSON.stringify(done.data));
  assert.equal(done.data.fileId, uploadId);
  const again = await call(base, "GET", `/uploads/${uploadId}`, { auth });
  assert.equal(again.data.completed, true);

  const downloaded = await call(base, "GET", `/attachments/${uploadId}`, {
    auth,
  });
  assert.deepEqual(downloaded.data, original);
  const history = await call(
    base,
    "GET",
    "/sessions/resumable-session/history",
    { auth }
  );
  assert.deepEqual(
    history.data.map(({ data }) => data.filename),
    ["big.iso"]
  );

  const empty = await call(
    base,
    "POST",
    "/uploads",
    json({ name: "empty.txt", size: 0 })
  );
  const emptyDone = await call(
    base,
    "PATCH",
    `/uploads/${empty.data.uploadId}`,
    {
      auth,
      body: Buffer.alloc(0),
      headers: { "Upload-Offset": "0" },
    }
  );
  assert.equal(emptyDone.data.completed, true);

  const stored = await readAllFiles(server.dataDir);
  assert.equal(
    stored.includes("big.iso"),
    false,
    "the file name is stored encrypted"
  );
  assert.equal(server.output().includes(PASSWORD), false);
});
