// Soak test for very large files through the browser: a real file picked in
// Chrome, uploaded with the app's resumable chunked upload, then downloaded
// through the streaming service worker and verified byte for byte. Traffic
// goes through a proxy that can drop the network, to test recovery.
//
//   SOAK_FILE=/files/big.bin SOAK_SHA256=... node scripts/soak/browser.mjs
//
// Chrome must share the network namespace with this script and the app, and
// see SOAK_FILE at the same path (see remote.sh).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";

import { connectBrowser, waitFor } from "../lib/cdp.mjs";
import { acknowledgeNotice } from "../lib/fixtures.mjs";
import { startFlakyProxy } from "./flakyProxy.mjs";

const target = new URL(
  process.env.TRANSFER_BASE_URL || "http://localhost:6611/secure-file-transfer"
);
const file = process.env.SOAK_FILE;
const expected = process.env.SOAK_SHA256;
const downloads = process.env.E2E_DOWNLOADS || "/downloads";
const artifacts = process.env.E2E_ARTIFACTS || "/artifacts";
const password = "soak-browser-password";
const size = fs.statSync(file).size;
const name = path.basename(file);
const results = { file, size, steps: [] };

const mib = (bytes) => bytes / 1024 / 1024;
const log = (...parts) => console.log(new Date().toISOString(), ...parts);
function record(step, details) {
  results.steps.push({ step, ...details });
  log(step, JSON.stringify(details));
}

const proxy = await startFlakyProxy({
  listenPort: 7000,
  targetHost: target.hostname,
  targetPort: Number(target.port),
});
const base = `${proxy.url}${target.pathname.replace(/\/+$/, "")}`;
const browser = await connectBrowser();
const page = await browser.newIsolatedPage({ width: 1280, height: 900 });
await browser.allowDownloads(downloads, page.browserContextId);

async function uploadState() {
  return page.evaluate(`(() => {
    const track = document.querySelector('.upload-current-track');
    const failed = document.querySelector('.upload-queue-item.phase-failed, .upload-progress-icon.has-failure');
    const done = [...document.querySelectorAll('.message-file .file-message-copy strong')]
      .some((node) => node.textContent === ${JSON.stringify(name)});
    return {
      percent: track ? Number(track.getAttribute('aria-valuenow')) : null,
      failed: Boolean(failed),
      done,
    };
  })()`);
}

function pickFile() {
  return page.chooseFiles("button[aria-label='Upload files']", [file]);
}

// Waits for the upload to finish, logging progress; `onProgress` may act on
// the percentage (to interrupt). Returns the first percentage seen.
async function followUpload(label, onProgress = async () => {}) {
  const started = Date.now();
  let first = null;
  let last = -1;
  for (;;) {
    const state = await uploadState();
    if (state.done) break;
    if (state.failed) throw new Error(`${label}: upload failed`);
    if (state.percent !== null) {
      // The first real progress shows where a resumed upload picked up.
      if (state.percent > 0) first ??= state.percent;
      if (Math.floor(state.percent / 10) !== Math.floor(last / 10)) {
        log(label, `${state.percent.toFixed(1)}%`);
      }
      last = state.percent;
      if (await onProgress(state.percent))
        return { interrupted: true, first, last };
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const seconds = (Date.now() - started) / 1000;
  return {
    seconds,
    first,
    mibPerSecond: (mib(size) * (100 - (first || 0))) / 100 / seconds,
  };
}

async function sha256(target) {
  const hash = crypto.createHash("sha256");
  await pipeline(
    fs.createReadStream(target, { highWaterMark: 4 * 1024 * 1024 }),
    hash
  );
  return hash.digest("hex");
}

async function download(label, { dropAt } = {}) {
  const before = new Set(browser.downloads.keys());
  const started = Date.now();
  await page.click(`.file-primary-action[aria-label='Download ${name}']`);
  let dropped = false;
  const entry = await waitFor(
    async () => {
      const current = [...browser.downloads.entries()].find(
        ([guid]) => !before.has(guid)
      );
      if (!current) return null;
      const [, info] = current;
      if (dropAt && !dropped && info.receivedBytes >= size * dropAt) {
        dropped = true;
        log(label, "dropping the network for 10 s");
        proxy.drop(10000);
      }
      return info.state === "completed" || info.state === "canceled"
        ? current
        : null;
    },
    label,
    3 * 60 * 60 * 1000
  );
  const seconds = (Date.now() - started) / 1000;
  const [guid, info] = entry;
  const details = {
    state: info.state,
    seconds,
    receivedBytes: info.receivedBytes,
    dropped,
  };
  if (info.state === "completed") {
    details.mibPerSecond = mib(size) / seconds;
    details.matches = (await sha256(path.join(downloads, guid))) === expected;
  }
  record(label, details);
  await fs.promises.rm(path.join(downloads, guid), { force: true });
  return details;
}

try {
  // A new session.
  await page.goto(`${base}/`, "!!document.querySelector('.home-hero')");
  await acknowledgeNotice(page);
  await page.click(".home-actions .button.is-primary");
  await page.type("input[autocomplete='new-password']", password);
  await page.type("input[id$='-confirm']", password);
  await page.click(".unlock-submit");
  await page.waitFor(
    "!!document.querySelector('.session-empty-state')",
    "session",
    60000
  );

  if (process.env.SOAK_MODE === "slow-download") {
    // A download long enough that Chrome could stop the service worker
    // streaming it: upload at full speed, then download throttled.
    await pickFile();
    record("upload", await followUpload("upload"));
    const rate = Number(process.env.SOAK_RATE || 4 * 1024 * 1024);
    proxy.throttle(rate);
    log(
      "slow download",
      `${mib(rate).toFixed(1)} MiB/s, about ${(size / rate / 60).toFixed(
        1
      )} minutes`
    );
    await download("slow-download");
  } else {
    await uploadAndDownload();
  }
} catch (error) {
  record("error", { message: error.message });
  await page
    .screenshot(path.join(artifacts, "browser-failure.png"))
    .catch(() => {});
  process.exitCode = 1;
} finally {
  fs.writeFileSync(
    path.join(artifacts, "results.json"),
    JSON.stringify(results, null, 2)
  );
  await browser.close();
  await proxy.close();
}

async function uploadAndDownload() {
  // Upload, reload at 30%, pick the file again: it should resume.
  await pickFile();
  const firstPart = await followUpload(
    "upload",
    async (percent) => percent >= 30
  );
  record("upload-until-reload", firstPart);
  await page.send("Page.reload");
  await page.waitFor(
    "!!document.querySelector('.session-empty-state, .session-message-list')",
    "reloaded",
    60000
  );
  await pickFile();
  let droppedDuringUpload = false;
  const resumed = await followUpload("resumed upload", async (percent) => {
    if (!droppedDuringUpload && percent >= 60) {
      droppedDuringUpload = true;
      log("resumed upload", "dropping the network for 10 s");
      proxy.drop(10000);
    }
    return false;
  });
  record("upload-after-reload", {
    ...resumed,
    resumedFrom: resumed.first,
    droppedDuringUpload,
  });

  await download("download");
  await download("download-with-network-drop", { dropAt: 0.4 });
}
