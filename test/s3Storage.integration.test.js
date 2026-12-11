// S3 storage, against a real S3-compatible service. Runs when
// S3_TEST_ENDPOINT is set:
//
//   docker compose --profile s3 up -d s3
//   docker compose run --rm -e S3_TEST_ENDPOINT=http://s3:8333 api npm test
//
// To check another service, name an existing bucket and a key prefix to
// work under; credentials come from AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY:
//
//   S3_TEST_ENDPOINT=https://s3.example.com S3_TEST_BUCKET=team \
//   S3_TEST_PREFIX=transfer/_smoke node --test test/s3Storage.integration.test.js
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import test from "node:test";
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

import { diskUsage, startServer } from "./support/server.js";

const endpoint = process.env.S3_TEST_ENDPOINT;
const skip = endpoint ? false : "set S3_TEST_ENDPOINT to run S3 storage tests";
const existingBucket = process.env.S3_TEST_BUCKET;
const BUCKET = existingBucket || "transfer-test";
// Every object the tests write is under this prefix.
const ROOT = (process.env.S3_TEST_PREFIX || "runs").replace(/^\/+|\/+$/g, "");
const credentials = existingBucket
  ? {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    }
  : { accessKeyId: "test", secretAccessKey: "test-secret" };
const s3 = endpoint
  ? new S3Client({
      endpoint,
      region: "us-east-1",
      forcePathStyle: true,
      credentials,
      requestChecksumCalculation: "WHEN_REQUIRED",
      requestHandler: { connectionTimeout: 3000, requestTimeout: 5000 },
    })
  : null;

// In someone else's bucket, remove everything this run wrote.
test.after(async () => {
  if (s3 && existingBucket) {
    for (const key of await keys(`${ROOT}/`)) {
      await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }));
    }
  }
  s3?.destroy();
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const basic = (sessionId, password) =>
  `Basic ${Buffer.from(`${sessionId}:${password}`).toString("base64")}`;

async function waitFor(check, label, timeout = 20000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await sleep(200);
  }
}

async function keys(prefix) {
  const found = [];
  let token;
  do {
    const page = await s3.send(
      new ListObjectsV2Command({
        Bucket: BUCKET,
        Prefix: prefix,
        ContinuationToken: token,
      })
    );
    found.push(...(page.Contents || []).map((object) => object.Key));
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return found;
}

function patternFile(size, seed = 1) {
  const bytes = Buffer.alloc(size);
  for (let index = 0; index < size; index += 1) {
    bytes[index] = (index * 13 + seed * 7 + (index >>> 10)) % 251;
  }
  return bytes;
}

const hash = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

function s3Server(prefix, env = {}, options) {
  return startServer(
    {
      STORAGE_BACKEND: "s3",
      S3_BUCKET: BUCKET,
      S3_PREFIX: prefix,
      S3_ENDPOINT: endpoint,
      S3_FORCE_PATH_STYLE: "true",
      AWS_ACCESS_KEY_ID: credentials.accessKeyId,
      AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
      S3_SYNC_INTERVAL_SECONDS: "1",
      UPLOAD_CHUNK_SIZE_BYTES: String(64 * 1024),
      ...env,
    },
    options
  );
}

function api(server, auth) {
  return async (method, route, body) => {
    const response = await fetch(`${server.base}${route}`, {
      method,
      headers: { Authorization: auth },
      body,
    });
    const buffer = Buffer.from(await response.arrayBuffer());
    const json = (response.headers.get("content-type") || "").includes("json");
    return {
      status: response.status,
      data: json ? JSON.parse(buffer.toString("utf8")) : buffer,
    };
  };
}

function fileForm(contents, name) {
  const form = new FormData();
  form.append("file", new Blob([contents]), name);
  return form;
}

function textForm(text) {
  const form = new FormData();
  form.append("text", text);
  return form;
}

test.before(async () => {
  if (skip) return;
  // A freshly started S3 service may not accept writes for a few seconds.
  await waitFor(
    async () => {
      try {
        if (!existingBucket) {
          await s3
            .send(new CreateBucketCommand({ Bucket: BUCKET }))
            .catch((error) => {
              if (!/BucketAlready(OwnedByYou|Exists)/.test(error.name))
                throw error;
            });
        }
        await s3.send(
          new PutObjectCommand({
            Bucket: BUCKET,
            Key: `${ROOT}/ready`,
            Body: "x",
          })
        );
        return true;
      } catch {
        return false;
      }
    },
    "S3 to accept writes",
    90000
  );
});

test(
  "files reach S3 as chunks under the prefix and survive a lost disk",
  { skip },
  async (t) => {
    const prefix = `${ROOT}/${crypto.randomUUID()}/transfer`;
    const auth = basic("s3-session", "s3-password-123");
    // Objects outside the prefix, or not ours inside it, are never touched.
    await s3.send(
      new PutObjectCommand({
        Bucket: BUCKET,
        Key: `${prefix}-sibling/keep`,
        Body: "x",
      })
    );
    await s3.send(
      new PutObjectCommand({
        Bucket: BUCKET,
        Key: `${prefix}/README`,
        Body: "x",
      })
    );

    let server = await s3Server(prefix);
    t.after(() => server.close());
    let call = api(server, auth);
    const original = patternFile(200 * 1024);
    assert.equal(
      (await call("POST", "/text", textForm("kept through a disk loss")))
        .status,
      200
    );
    const uploaded = await call(
      "POST",
      "/file",
      fileForm(original, "data.bin")
    );
    assert.equal(uploaded.status, 200, JSON.stringify(uploaded.data));
    const fileId = uploaded.data.fileId;

    // Four 64 KiB chunks, stored separately; then a database snapshot.
    await waitFor(
      async () => (await keys(`${prefix}/chunks/${fileId}/`)).length === 4,
      "chunks in S3"
    );
    await waitFor(
      async () =>
        (
          await keys(`${prefix}/db/`)
        ).includes(`${prefix}/db/transfer.sqlite3.gz`),
      "snapshot in S3"
    );
    await sleep(1500); // One more sync, so the snapshot records the chunks.
    for (const key of await keys(prefix)) {
      assert.ok(
        key.startsWith(`${prefix}/`) || key === `${prefix}-sibling/keep`,
        key
      );
    }

    // The disk is lost: crash, then start on an empty directory.
    await server.stop("SIGKILL");
    await fs.rm(server.dataDir, { recursive: true, force: true });
    server = await s3Server(prefix);
    call = api(server, auth);
    assert.match(server.output(), /restored the database from the S3 snapshot/);
    const history = await call("GET", "/sessions/s3-session/history");
    assert.equal(history.status, 200, JSON.stringify(history.data));
    assert.deepEqual(
      history.data.map(({ data }) => data.text ?? data.filename),
      ["kept through a disk loss", "data.bin"]
    );
    const downloaded = await call("GET", `/attachments/${fileId}`);
    assert.equal(hash(downloaded.data), hash(original), "read back from S3");

    // Deleting the message deletes its chunks from S3.
    const fileMessage = history.data[1];
    assert.equal(
      (await call("DELETE", `/sessions/s3-session/messages/${fileMessage.id}`))
        .status,
      200
    );
    await waitFor(
      async () => (await keys(`${prefix}/chunks/`)).length === 0,
      "chunks deleted from S3"
    );
    assert.ok((await keys(`${prefix}-sibling/`)).length === 1);
    assert.ok((await keys(`${prefix}/README`)).length === 1);
  }
);

test(
  "local disk stays under its limit for a file larger than the limit",
  { skip },
  async (t) => {
    const prefix = `${ROOT}/${crypto.randomUUID()}/transfer`;
    const limit = 4 * 1024 * 1024;
    const server = await s3Server(prefix, {
      LOCAL_DISK_LIMIT_BYTES: String(limit),
      // No periodic sync: only space pressure moves chunks to S3.
      S3_SYNC_INTERVAL_SECONDS: "3600",
    });
    t.after(() => server.close());
    const call = api(server, basic("big-session", "big-password-123"));

    let peak = 0;
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        peak = Math.max(peak, await diskUsage(server.dataDir).catch(() => 0));
        await sleep(25);
      }
    })();
    const original = patternFile(12 * 1024 * 1024, 2);
    const uploaded = await call("POST", "/file", fileForm(original, "big.bin"));
    assert.equal(
      uploaded.status,
      200,
      `${JSON.stringify(uploaded.data)}\n${server.output().slice(-4000)}`
    );
    const downloaded = await call(
      "GET",
      `/attachments/${uploaded.data.fileId}`
    );
    sampling = false;
    await sampler;

    assert.equal(hash(downloaded.data), hash(original));
    assert.ok(
      peak <= limit,
      `local disk peaked at ${peak} bytes, over ${limit}`
    );
    assert.ok(peak > limit / 2, "the test exercised the limit");
    assert.ok(
      (await keys(`${prefix}/chunks/${uploaded.data.fileId}/`)).length > 100
    );
  }
);

test(
  "expired files and orphaned objects are removed from S3",
  { skip },
  async (t) => {
    const prefix = `${ROOT}/${crypto.randomUUID()}/transfer`;
    const orphan = `${prefix}/chunks/${crypto.randomUUID()}/0`;
    await s3.send(
      new PutObjectCommand({ Bucket: BUCKET, Key: orphan, Body: "stale" })
    );
    const server = await s3Server(prefix, {
      MESSAGE_RETENTION_SECONDS: "4",
      MESSAGE_PRUNE_INTERVAL_SECONDS: "1",
      S3_RECONCILE_INTERVAL_SECONDS: "3",
    });
    t.after(() => server.close());
    const call = api(server, basic("expiring", "expiring-password"));
    const uploaded = await call(
      "POST",
      "/file",
      fileForm(patternFile(100 * 1024), "soon-gone.bin")
    );
    assert.equal(uploaded.status, 200);

    await waitFor(
      async () =>
        (await keys(`${prefix}/chunks/${uploaded.data.fileId}/`)).length === 2,
      "chunks in S3"
    );
    await waitFor(async () => !(await keys(orphan)).length, "orphan swept");
    await waitFor(
      async () => (await keys(`${prefix}/chunks/`)).length === 0,
      "expired chunks deleted",
      30000
    );
  }
);

test("a clean shutdown syncs before exiting", { skip }, async (t) => {
  const prefix = `${ROOT}/${crypto.randomUUID()}/transfer`;
  const auth = basic("graceful", "graceful-password");
  let server = await s3Server(prefix, { S3_SYNC_INTERVAL_SECONDS: "3600" });
  t.after(() => server.close());
  await api(server, auth)(
    "POST",
    "/text",
    textForm("written just before a restart")
  );
  await server.stop("SIGTERM");
  await fs.rm(server.dataDir, { recursive: true, force: true });

  server = await s3Server(prefix, { S3_SYNC_INTERVAL_SECONDS: "3600" });
  const history = await api(server, auth)("GET", "/sessions/graceful/history");
  assert.deepEqual(
    history.data.map(({ data }) => data.text),
    ["written just before a restart"]
  );
});

test(
  "parallel browser chunk uploads respect the local disk limit",
  { skip },
  async (t) => {
    const { bytesToBase64Url } = await import("../src/crypto/encoding.js");
    const { sealMessage } = await import("../src/crypto/envelope.js");
    const { createFileKey, encryptChunk, importFileKey } = await import(
      "../src/crypto/fileCrypto.js"
    );
    const { deriveSessionKeys, roomIdForSession } = await import(
      "../src/crypto/keys.js"
    );
    const prefix = `${ROOT}/${crypto.randomUUID()}/transfer`;
    const limit = 4 * 1024 * 1024;
    const server = await s3Server(prefix, {
      LOCAL_DISK_LIMIT_BYTES: String(limit),
      S3_SYNC_INTERVAL_SECONDS: "3600",
    });
    t.after(() => server.close());

    const parameters = {
      salt: bytesToBase64Url(new Uint8Array(16).fill(5)),
      kdf: { name: "PBKDF2", hash: "SHA-256", iterations: 100000 },
    };
    const roomId = await roomIdForSession("parallel-room");
    const keys = await deriveSessionKeys("parallel-password", parameters);
    const headers = { Authorization: `Bearer ${keys.token}` };
    const json = (body) => ({
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    await fetch(`${server.base}/api/rooms/${roomId}`, {
      method: "PUT",
      ...json(parameters),
    });

    const chunkSize = 64 * 1024;
    const totalChunks = 96;
    const uploadId = crypto.randomUUID();
    const fileKey = createFileKey();
    const key = await importFileKey(fileKey);
    const original = patternFile(chunkSize * totalChunks, 3);
    await fetch(`${server.base}/api/rooms/${roomId}/uploads`, {
      method: "POST",
      ...json({ uploadId, chunkSize, totalChunks }),
    });

    let peak = 0;
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        peak = Math.max(peak, await diskUsage(server.dataDir).catch(() => 0));
        await sleep(10);
      }
    })();
    let next = 0;
    const statuses = [];
    await Promise.all(
      Array.from({ length: 12 }, async () => {
        while (next < totalChunks) {
          const index = next;
          next += 1;
          const body = await encryptChunk(
            key,
            original.subarray(index * chunkSize, (index + 1) * chunkSize),
            { uploadId, index, final: index === totalChunks - 1, chunkSize }
          );
          const response = await fetch(
            `${server.base}/api/rooms/${roomId}/uploads/${uploadId}/chunks/${index}`,
            { method: "PUT", headers, body }
          );
          statuses.push(response.status);
          await response.arrayBuffer();
        }
      })
    );
    sampling = false;
    await sampler;

    assert.deepEqual([...new Set(statuses)], [200]);
    assert.ok(
      peak <= limit,
      `local disk peaked at ${peak} bytes, over ${limit}`
    );
    const completed = await fetch(
      `${server.base}/api/rooms/${roomId}/uploads/${uploadId}/complete`,
      {
        method: "POST",
        ...json({
          clientId: uploadId,
          envelope: await sealMessage(keys.messageKey, roomId, {
            type: "file",
            uploadId,
            chunkSize,
            totalChunks,
            size: original.length,
            key: fileKey,
          }),
        }),
      }
    );
    assert.equal(completed.status, 200);
  }
);
