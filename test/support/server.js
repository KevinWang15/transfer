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
export async function startServer(env = {}) {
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
  return {
    base: `http://127.0.0.1:${port}`,
    dataDir,
    output: () => output,
    async close() {
      child.kill("SIGTERM");
      await new Promise((resolve) => child.once("exit", resolve));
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
