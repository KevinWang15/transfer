// Soak test for very large files through the command-line API: a streaming
// multipart upload of SOAK_FILE, then a download hashed on the fly.
//
//   SOAK_FILE=/files/big.bin TRANSFER_BASE_URL=http://localhost:6611/secure-file-transfer \
//     node scripts/soak/api.mjs
//
// Optional: SOAK_SHA256 (expected hash; computed if absent), SOAK_SESSION,
// SOAK_PASSWORD, SOAK_RESULTS (JSON results file).
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";

const base = new URL(
  process.env.TRANSFER_BASE_URL || "http://localhost:6611/secure-file-transfer"
);
const basePath = base.pathname.replace(/\/+$/, "");
const file = process.env.SOAK_FILE;
const session = process.env.SOAK_SESSION || `soak-api-${Date.now()}`;
const password = process.env.SOAK_PASSWORD || "soak-password-1234";
const auth = `Basic ${Buffer.from(`${session}:${password}`).toString(
  "base64"
)}`;
const results = { file, session, steps: [] };

const mib = (bytes) => bytes / 1024 / 1024;
const log = (...parts) => console.log(new Date().toISOString(), ...parts);

function record(step, details) {
  results.steps.push({ step, ...details });
  log(step, JSON.stringify(details));
}

function request(method, route, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        method,
        host: base.hostname,
        port: base.port,
        path: `${basePath}${route}`,
        headers: { Authorization: auth, ...headers },
      },
      resolve
    );
    req.on("error", reject);
    if (body) body(req);
    else req.end();
  });
}

async function readJson(response) {
  let text = "";
  for await (const chunk of response) text += chunk;
  return { status: response.statusCode, data: JSON.parse(text || "{}") };
}

async function sha256File(target) {
  const hash = crypto.createHash("sha256");
  await pipeline(
    fs.createReadStream(target, { highWaterMark: 4 * 1024 * 1024 }),
    hash
  );
  return hash.digest("hex");
}

// Uploads the file as multipart form data without loading it into memory.
async function upload() {
  const boundary = `soak${crypto.randomUUID()}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${path.basename(
      file
    )}"\r\nContent-Type: application/octet-stream\r\n\r\n`
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const size = fs.statSync(file).size;
  let sent = 0;
  const started = Date.now();
  const progress = setInterval(
    () =>
      log(
        "upload",
        `${mib(sent).toFixed(0)} MiB`,
        `${(mib(sent) / ((Date.now() - started) / 1000)).toFixed(1)} MiB/s`
      ),
    10000
  );
  try {
    const response = await request("POST", "/file", {
      headers: {
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
        "Content-Length": head.length + size + tail.length,
      },
      body: (req) => {
        req.write(head);
        const stream = fs.createReadStream(file, {
          highWaterMark: 1024 * 1024,
        });
        stream.on("data", (chunk) => (sent += chunk.length));
        stream.on("end", () => req.end(tail));
        stream.pipe(req, { end: false });
      },
    });
    const { status, data } = await readJson(response);
    const seconds = (Date.now() - started) / 1000;
    record("upload", {
      status,
      seconds,
      mibPerSecond: mib(size) / seconds,
      response: data,
    });
    if (status !== 200)
      throw new Error(`upload failed: ${status} ${JSON.stringify(data)}`);
    return data.fileId;
  } finally {
    clearInterval(progress);
  }
}

// Downloads and hashes; with `interruptAt` (0..1), aborts once and resumes
// with a Range request from where it stopped.
async function download(fileId, expected, { interruptAt } = {}) {
  const hash = crypto.createHash("sha256");
  const size = fs.statSync(file).size;
  let received = 0;
  let resumes = 0;
  const started = Date.now();
  while (received < size) {
    const headers = received ? { Range: `bytes=${received}-` } : {};
    const response = await request("GET", `/attachments/${fileId}?download=1`, {
      headers,
    });
    const expectedStatus = received ? 206 : 200;
    if (response.statusCode !== expectedStatus) {
      const body = await readJson(response).catch(() => ({}));
      throw new Error(
        `download returned ${
          response.statusCode
        } (expected ${expectedStatus}): ${JSON.stringify(body.data)}`
      );
    }
    try {
      for await (const chunk of response) {
        hash.update(chunk);
        received += chunk.length;
        if (interruptAt && !resumes && received >= size * interruptAt) {
          resumes += 1;
          response.destroy();
          break;
        }
      }
    } catch (error) {
      if (!resumes) throw error;
    }
    if (received < size && !resumes)
      throw new Error(`download ended early at ${received} bytes`);
  }
  const seconds = (Date.now() - started) / 1000;
  const actual = hash.digest("hex");
  record(interruptAt ? "download-with-resume" : "download", {
    seconds,
    mibPerSecond: mib(size) / seconds,
    resumes,
    matches: actual === expected,
  });
  if (actual !== expected) throw new Error("downloaded file doesn't match");
}

// Uploads with the resumable API, cutting the connection once at
// `interruptAt` and resuming from the offset the server reports.
async function resumableUpload({ interruptAt = 0.5 } = {}) {
  const size = fs.statSync(file).size;
  const started = Date.now();
  const startResponse = await request("POST", "/uploads", {
    headers: { "Content-Type": "application/json" },
    body: (req) => req.end(JSON.stringify({ name: path.basename(file), size })),
  });
  const { data: upload } = await readJson(startResponse);
  let interruptions = 0;
  let result;
  for (;;) {
    const { data: status } = await readJson(
      await request("GET", `/uploads/${upload.uploadId}`)
    );
    if (status.completed) break;
    const offset = status.offset;
    log("resumable", `sending from ${mib(offset).toFixed(0)} MiB`);
    try {
      const response = await request("PATCH", `/uploads/${upload.uploadId}`, {
        headers: {
          "Upload-Offset": String(offset),
          "Content-Type": "application/octet-stream",
          "Content-Length": String(size - offset),
        },
        body: (req) => {
          const stream = fs.createReadStream(file, {
            start: offset,
            highWaterMark: 1024 * 1024,
          });
          let sent = offset;
          stream.on("data", (chunk) => {
            sent += chunk.length;
            if (!interruptions && sent >= size * interruptAt) {
              interruptions += 1;
              log(
                "resumable",
                `cutting the connection at ${mib(sent).toFixed(0)} MiB`
              );
              stream.destroy();
              req.destroy();
            }
          });
          stream.pipe(req);
        },
      });
      result = (await readJson(response)).data;
      if (result.completed) break;
    } catch (error) {
      if (!interruptions) throw error;
    }
  }
  const seconds = (Date.now() - started) / 1000;
  record("resumable-upload", {
    seconds,
    mibPerSecond: mib(size) / seconds,
    interruptions,
  });
  return upload.uploadId;
}

if (!file) {
  console.error("Set SOAK_FILE to the file to upload.");
  process.exit(1);
}
const expected = process.env.SOAK_SHA256 || (await sha256File(file));
const fileId = await upload();
await download(fileId, expected);
if (process.env.SOAK_RESUME !== "0")
  await download(fileId, expected, { interruptAt: 0.5 });
if (process.env.SOAK_RESUMABLE !== "0") {
  const resumedId = await resumableUpload();
  await download(resumedId, expected);
}
if (process.env.SOAK_RESULTS) {
  fs.writeFileSync(process.env.SOAK_RESULTS, JSON.stringify(results, null, 2));
}
log("done");
