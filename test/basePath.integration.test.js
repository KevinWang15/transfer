import assert from "node:assert/strict";
import test from "node:test";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";

import { startServer } from "./support/server.js";

const PASSWORD = "base-path-password-42";
const basic = (sessionId, password) =>
  `Basic ${Buffer.from(`${sessionId}:${password}`).toString("base64")}`;

test("BASE_PATH serves the app, live updates, MCP and links under a prefix", async (t) => {
  const server = await startServer({ BASE_PATH: "/secure-file-transfer/" });
  t.after(() => server.close());
  const root = server.base;
  const base = `${root}/secure-file-transfer`;
  const auth = basic("prefixed-session", PASSWORD);

  // Only the prefix is served; its bare form redirects into the
  // service worker's scope and keeps the query.
  assert.equal((await fetch(`${base}/api/config`)).status, 200);
  assert.equal((await fetch(`${root}/api/config`)).status, 404);
  assert.equal((await fetch(`${root}/text`, { method: "POST" })).status, 404);
  const bare = await fetch(`${base}?from=link`, { redirect: "manual" });
  assert.equal(bare.status, 301);
  assert.equal(
    bare.headers.get("location"),
    "/secure-file-transfer/?from=link"
  );

  // Socket.IO answers on the prefixed path only.
  const handshake = (prefix) =>
    fetch(`${root}${prefix}/socket.io/?EIO=4&transport=polling`);
  const live = await handshake("/secure-file-transfer");
  assert.equal(live.status, 200);
  assert.match(await live.text(), /^0\{"sid"/);
  assert.equal((await handshake("")).status, 404);

  // URLs returned to the command line carry the prefix and work.
  const body = new FormData();
  body.append("name", "notes.txt");
  body.append("file", new Blob(["prefixed bytes"]), "notes.txt");
  const uploaded = await (
    await fetch(`${base}/file`, {
      method: "POST",
      headers: { Authorization: auth },
      body,
    })
  ).json();
  assert.equal(uploaded.url, `${base}/attachments/${uploaded.fileId}`);
  const downloaded = await fetch(uploaded.url, {
    headers: { Authorization: auth },
  });
  assert.equal(await downloaded.text(), "prefixed bytes");

  const resumable = await (
    await fetch(`${base}/uploads`, {
      method: "POST",
      headers: { Authorization: auth, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "big.iso", size: 10 }),
    })
  ).json();
  assert.equal(resumable.url, `${base}/uploads/${resumable.uploadId}`);

  const client = new Client({ name: "base-path-test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: auth } },
    })
  );
  t.after(() => client.close());
  const history = await client.callTool({
    name: "get_session_history",
    arguments: {},
  });
  assert.match(
    JSON.stringify(history),
    new RegExp(`${base}/attachments/${uploaded.fileId}`)
  );
});

test("an invalid BASE_PATH stops the server at startup", async () => {
  await assert.rejects(
    startServer({ BASE_PATH: "transfer app" }),
    /BASE_PATH must be empty or a path such as \/secure-file-transfer/
  );
});
