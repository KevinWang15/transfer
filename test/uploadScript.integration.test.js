// Runs public/cli/upload-resumable.sh against a test server. Needs bash and
// curl.
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { startServer } from "./support/server.js";

const run = promisify(execFile);
const script = fileURLToPath(
  new URL("../public/cli/upload-resumable.sh", import.meta.url)
);
const available = ["bash", "curl"].every(
  (tool) => spawnSync(tool, ["--version"]).status === 0
);
const skip = available ? false : "needs bash and curl";
const CHUNK_SIZE = 64 * 1024;
const SESSION = "script-session";
const PASSWORD = "script-password-7c1e";
const auth = `Basic ${Buffer.from(`${SESSION}:${PASSWORD}`).toString(
  "base64"
)}`;

test(
  "the resumable upload script sends a whole file under a base path",
  { skip },
  async (t) => {
    const server = await startServer({
      BASE_PATH: "/secure-file-transfer",
      UPLOAD_CHUNK_SIZE_BYTES: String(CHUNK_SIZE),
    });
    t.after(() => server.close());
    const work = await fs.mkdtemp(path.join(os.tmpdir(), "upload-script-"));
    t.after(() => fs.rm(work, { recursive: true, force: true }));
    const scratch = path.join(work, "tmp");
    await fs.mkdir(scratch);
    const file = path.join(work, "disk image.iso");
    const original = Buffer.alloc(CHUNK_SIZE * 3 + 1234);
    for (let index = 0; index < original.length; index += 1) {
      original[index] = (index * 11) % 253;
    }
    await fs.writeFile(file, original);

    const base = `${server.base}/secure-file-transfer`;
    const { stdout, stderr } = await run("bash", [script, file], {
      env: {
        PATH: process.env.PATH,
        TMPDIR: scratch,
        TRANSFER_URL: base,
        TRANSFER_SESSION: SESSION,
        TRANSFER_PASSWORD: PASSWORD,
      },
      timeout: 60000,
    });
    const result = JSON.parse(stdout.trim().split("\n").pop());
    assert.equal(result.completed, true, stderr);
    assert.equal(result.url, `${base}/attachments/${result.fileId}`);

    const downloaded = await fetch(result.url, {
      headers: { Authorization: auth },
    });
    assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), original);
    assert.deepEqual(
      await fs.readdir(scratch),
      [],
      "the credentials file is removed"
    );
    assert.ok(!stderr.includes(PASSWORD));
  }
);
