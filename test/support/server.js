// Starts an isolated Transfer server process for integration tests.
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.."
);

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

// `output()` returns everything the server wrote to stdout and stderr.
// Pass `dataDir` to reuse a directory; by default each server gets a new one,
// like a fresh disk.
export async function startServer(env = {}, { dataDir } = {}) {
  dataDir ??= await fs.mkdtemp(path.join(os.tmpdir(), "transfer-test-"));
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(root, "server/index.js")], {
    cwd: dataDir,
    env: {
      ...process.env,
      STORAGE_BACKEND: "local",
      PORT: String(port),
      DATA_DIR: dataDir,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const exited = new Promise((resolve) => child.once("exit", resolve));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(output)), 30000);
    const poll = setInterval(() => {
      if (output.includes("server listening")) {
        clearInterval(poll);
        clearTimeout(timer);
        resolve();
      }
    }, 20);
    exited.then((code) => {
      clearInterval(poll);
      clearTimeout(timer);
      reject(new Error(`server exited (${code}):\n${output}`));
    });
  });
  return {
    base: `http://127.0.0.1:${port}`,
    dataDir,
    output: () => output,
    // Stops the server; SIGKILL simulates a crash.
    async stop(signal = "SIGTERM") {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill(signal);
      }
      await exited;
    },
    async close() {
      await this.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    },
  };
}

// Every file under `directory`, concatenated, for checking what's at rest.
export async function readAllFiles(directory) {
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

// Total size of the files under `directory`.
export async function diskUsage(directory) {
  let total = 0;
  for (const entry of await fs.readdir(directory, {
    withFileTypes: true,
    recursive: true,
  })) {
    if (entry.isFile()) {
      total += (await fs.stat(path.join(entry.parentPath, entry.name))).size;
    }
  }
  return total;
}
