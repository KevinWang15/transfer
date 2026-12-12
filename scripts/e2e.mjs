// End-to-end browser test for Transfer. Run it with:
//
//   docker compose --profile e2e up --build --exit-code-from e2e e2e
//
// It drives two isolated browser profiles (two "devices") against the
// production build and checks that the server only ever handles ciphertext.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { deriveSessionKeys, roomIdForSession } from "../src/crypto/keys.js";
import { connectBrowser, waitFor } from "./lib/cdp.mjs";
import {
  acknowledgeNotice,
  addFiles,
  patternBytes,
  sampleFilesScript,
} from "./lib/fixtures.mjs";

// The browser's view of the app, and the test runner's view of the API.
const base = process.env.TRANSFER_BASE_URL || "http://localhost:6611";
const apiBase = process.env.E2E_API_URL || base;
const artifacts = path.resolve(process.env.E2E_ARTIFACTS || "e2e-artifacts");
const downloadDir = process.env.E2E_DOWNLOADS || "/downloads";
const password = "correct-horse-battery-staple";
const secretText = "E2E-CANARY: the vault code is 4417";
const largeFile = { name: "dataset.bin", size: 9 * 1024 * 1024 + 12345 };
const checks = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function pass(label) {
  checks.push(label);
  console.log(`PASS ${label}`);
}

async function api(route, { token, method = "GET" } = {}) {
  const response = await fetch(`${apiBase}/api/${route}`, {
    method,
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  return {
    status: response.status,
    body: await response.json().catch(() => null),
  };
}

await fs.mkdir(artifacts, { recursive: true });
const browser = await connectBrowser();
try {
  // Device A creates a session.
  const desktop = await browser.newIsolatedPage({ width: 1440, height: 900 });
  await desktop.goto(`${base}/`, "!!document.querySelector('.home-hero')");

  // A first-time visitor reads the retention rules before using the app.
  await desktop.waitFor(
    "!!document.querySelector('.feedback-dialog .first-visit-rules')",
    "first-visit notice"
  );
  const noticeShownAt = Date.now();
  const notice = await desktop.evaluate(
    "document.querySelector('.feedback-dialog').textContent"
  );
  assert.match(notice, /deleted after 3 days/);
  // The e2e server deletes empty sessions after 30 seconds.
  assert.match(notice, /Empty sessions are deleted after 30 seconds/);
  const confirmDisabled =
    "document.querySelector('.feedback-dialog-actions .primary')?.disabled";
  assert.equal(await desktop.evaluate(confirmDisabled), true);
  await desktop.press("Escape");
  await sleep(300);
  assert.equal(
    await desktop.evaluate(
      "!!document.querySelector('.feedback-dialog[open] .first-visit-rules')"
    ),
    true,
    "Escape doesn't skip the notice"
  );
  await desktop.waitFor(`${confirmDisabled} === false`, "countdown", 10000);
  assert.ok(Date.now() - noticeShownAt >= 2000, "the button counts down");
  await desktop.click(".feedback-dialog-actions .primary");
  await desktop.waitFor("!document.querySelector('.first-visit-rules')");
  await desktop.goto(`${base}/`, "!!document.querySelector('.home-hero')");
  await sleep(1500);
  assert.equal(
    await desktop.evaluate("!!document.querySelector('.first-visit-rules')"),
    false,
    "shown once per browser"
  );
  pass("first-time visitors must read the retention notice, once");

  await desktop.click(".home-actions .button.is-primary");
  await desktop.waitFor("!!document.querySelector('.unlock-card.is-create')");
  const sessionId = await desktop.evaluate(
    "document.querySelector('.unlock-session-chip code').textContent"
  );
  assert.match(sessionId, /^[0-9a-z]{5}(-[0-9a-z]{5}){3}$/);

  await desktop.type("input[autocomplete='new-password']", "short");
  await desktop.type("input[id$='-confirm']", "short");
  await desktop.click(".unlock-submit");
  await desktop.waitFor(
    "document.querySelector('.unlock-error')?.textContent.includes('8 characters')"
  );
  pass("short passwords are rejected before a session is created");

  await desktop.evaluate(`(() => {
    for (const input of document.querySelectorAll('.unlock-input input')) {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, '');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  })()`);
  await desktop.type("input[autocomplete='new-password']", password);
  await desktop.type("input[id$='-confirm']", password);
  await desktop.click(".unlock-submit");
  await desktop.waitFor(
    "!!document.querySelector('.session-empty-state')",
    "empty session",
    30000
  );
  await desktop.waitFor(
    "!!document.querySelector('.connection-state.connected')",
    "socket"
  );
  pass("a new session is created with a password");

  const roomId = await roomIdForSession(sessionId);
  const room = await api(`rooms/${roomId}`);
  assert.equal(room.status, 200);
  assert.equal(room.body.exists, true);
  assert.equal(JSON.stringify(room.body).includes(sessionId), false);
  const keys = await deriveSessionKeys(password, room.body);
  const wrongKeys = await deriveSessionKeys("not-the-password", room.body);
  assert.equal((await api(`rooms/${roomId}/messages`)).status, 401);
  assert.equal(
    (await api(`rooms/${roomId}/messages`, { token: wrongKeys.token })).status,
    401
  );
  pass("the server refuses requests without the password-derived key");

  await desktop.type("textarea", secretText);
  await desktop.press("Enter", { modifiers: 2 });
  await desktop.waitFor(
    "document.querySelectorAll('.message-text:not(.delivery-sending)').length === 1"
  );
  await desktop.evaluate(sampleFilesScript);
  await addFiles(desktop, [
    "image",
    ["pattern", largeFile.size, largeFile.name],
  ]);
  await desktop.waitFor(
    "document.querySelectorAll('.message-file').length === 2",
    "uploads to finish",
    60000
  );
  await desktop.waitFor(
    "!!document.querySelector('.image-file-preview.is-decrypted img')"
  );
  await desktop.screenshot(path.join(artifacts, "e2e-desktop-session.png"));
  pass("text, an image, and a multi-chunk file are sent");

  const records = (await api(`rooms/${roomId}/messages`, { token: keys.token }))
    .body.messages;
  assert.equal(records.length, 3);
  const serverView = JSON.stringify(records);
  for (const plaintext of [
    secretText,
    "vault code",
    largeFile.name,
    "launch-board",
    sessionId,
  ]) {
    assert.equal(
      serverView.includes(plaintext),
      false,
      `server saw ${plaintext}`
    );
  }
  const big = records.find(
    (record) => record.blob && record.blob.size > 9 * 1024 * 1024
  );
  assert.ok(big, "large file record");
  assert.equal(
    big.blob.size % (4 * 1024 * 1024 + 28),
    0,
    "padded to whole chunks"
  );
  pass("the server only stores opaque envelopes and padded ciphertext");

  // Device B joins with the password.
  const phone = await browser.newIsolatedPage({
    width: 390,
    height: 844,
    mobile: true,
    scale: 2,
  });
  await browser.allowDownloads(downloadDir, phone.browserContextId);
  await phone.goto(
    `${base}/s/${sessionId}`,
    "!!document.querySelector('.unlock-card.is-join')"
  );
  await acknowledgeNotice(phone);
  await phone.type("input[autocomplete='current-password']", "guess-1234");
  await phone.click(".unlock-submit");
  await phone.waitFor(
    "document.querySelector('.unlock-error')?.textContent.includes('incorrect')"
  );
  pass("a wrong password is rejected");

  await phone.type("input[autocomplete='current-password']", password);
  await phone.click(".unlock-submit");
  await phone.waitFor(
    "document.querySelectorAll('.message').length === 3",
    "history",
    30000
  );
  assert.equal(
    await phone.evaluate(
      "document.querySelector('.message-text-content').textContent"
    ),
    secretText
  );
  await phone.waitFor(
    "!!document.querySelector('.image-file-preview.is-decrypted img')",
    "preview",
    20000
  );
  assert.equal(
    await phone.evaluate(
      "document.querySelector('.message-file .message-sender').textContent"
    ),
    "Chrome on Linux"
  );
  await phone.screenshot(path.join(artifacts, "e2e-mobile-session.png"));
  pass("another device decrypts history and image previews");

  await phone.type("textarea", "Reply from the second device");
  await phone.press("Enter", { modifiers: 2 });
  await desktop.waitFor(
    "[...document.querySelectorAll('.message-text-content')].some((node) => node.textContent === 'Reply from the second device')",
    "live message"
  );
  pass("messages arrive live on the other device");

  // Streamed download through the service worker, verified byte for byte.
  const expectedHash = crypto
    .createHash("sha256")
    .update(patternBytes(largeFile.size))
    .digest("hex");
  await phone.waitFor(
    "navigator.serviceWorker.ready.then((r) => !!r.active)",
    "service worker",
    15000
  );
  const before = new Set(browser.downloads.keys());
  await phone.click(
    `.file-primary-action[aria-label='Download ${largeFile.name}']`
  );
  const download = await waitFor(
    () =>
      [...browser.downloads.entries()].find(
        ([guid, entry]) => !before.has(guid) && entry.state === "completed"
      ),
    "streamed download",
    60000
  );
  const saved = await fs.readFile(path.join(downloadDir, download[0]));
  assert.equal(saved.length, largeFile.size);
  assert.equal(
    crypto.createHash("sha256").update(saved).digest("hex"),
    expectedHash
  );
  assert.equal(download[1].name, largeFile.name);
  pass("a large file streams to disk, decrypted and byte-identical");

  // The command-line API writes the same encrypted format browsers read.
  const cliFile = { name: "from-cli.bin", size: 300 * 1024 + 5 };
  const cliForm = new FormData();
  cliForm.append("file", new Blob([patternBytes(cliFile.size)]), cliFile.name);
  const cliUpload = await fetch(`${apiBase}/file`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${sessionId}:${password}`).toString(
        "base64"
      )}`,
    },
    body: cliForm,
  }).then((response) => response.json());
  assert.equal(cliUpload.success, true, JSON.stringify(cliUpload));
  await phone.waitFor(
    "[...document.querySelectorAll('.message-file .message-sender')].some((node) => node.textContent === 'Command line')",
    "API upload on the phone"
  );
  const beforeCli = new Set(browser.downloads.keys());
  await phone.click(
    `.file-primary-action[aria-label='Download ${cliFile.name}']`
  );
  const cliDownload = await waitFor(
    () =>
      [...browser.downloads.entries()].find(
        ([guid, entry]) => !beforeCli.has(guid) && entry.state === "completed"
      ),
    "API file download",
    60000
  );
  const cliSaved = await fs.readFile(path.join(downloadDir, cliDownload[0]));
  assert.equal(
    crypto.createHash("sha256").update(cliSaved).digest("hex"),
    crypto.createHash("sha256").update(patternBytes(cliFile.size)).digest("hex")
  );
  pass("a file uploaded with the command-line API decrypts in the browser");

  // The helper script the API dialog tells people to download.
  const script = await fetch(`${apiBase}/cli/upload-resumable.sh`);
  assert.equal(script.status, 200);
  assert.doesNotMatch(script.headers.get("content-type") || "", /html/);
  assert.match(await script.text(), /^#!\/usr\/bin\/env bash\n/);
  pass("the command-line upload script is served with the app");

  // Deletion propagates.
  await desktop.hover(".message-text");
  await desktop.click(".message-text .message-delete-action");
  await desktop.waitFor(
    "!!document.querySelector('.feedback-dialog .primary')"
  );
  await desktop.click(".feedback-dialog .primary");
  await phone.waitFor(
    "document.querySelectorAll('.message').length === 4",
    "deletion on phone"
  );
  pass("deleting a message removes it on every device");

  // Remembered keys unlock without the password; locking forgets them.
  await phone.goto(
    `${base}/s/${sessionId}`,
    "document.querySelectorAll('.message').length === 4"
  );
  pass("a remembered session reopens without the password");

  // An interrupted upload resumes after a reload, from where it stopped.
  // Two of its six chunks are let through and the rest held; once at least
  // one has landed (16.7%), the page reloads mid-upload.
  const resumeFile = { name: "resume.bin", size: 24 * 1024 * 1024 };
  const uploadPercent =
    "Number(document.querySelector('.upload-current-track')?.getAttribute('aria-valuenow') || 0)";
  let chunksAllowed = 0;
  desktop.on("Fetch.requestPaused", ({ requestId }) => {
    if (chunksAllowed < 2) {
      chunksAllowed += 1;
      desktop.send("Fetch.continueRequest", { requestId }).catch(() => {});
    }
  });
  await desktop.send("Fetch.enable", {
    patterns: [{ urlPattern: "*/uploads/*/chunks/*" }],
  });
  await desktop.evaluate(sampleFilesScript);
  await addFiles(desktop, [["pattern", resumeFile.size, resumeFile.name]]);
  await desktop.waitFor(`${uploadPercent} >= 16`, "partial upload", 60000);
  await desktop.goto(
    `${base}/s/${sessionId}`,
    "!!document.querySelector('.session-message-list')"
  );
  await desktop.send("Fetch.disable");
  await desktop.waitFor(
    "document.querySelector('.resume-banner')?.textContent.includes('resume.bin')",
    "resume banner"
  );
  await desktop.evaluate(sampleFilesScript);
  // The page records the first progress it shows: a fast local upload can
  // finish between two polls.
  await desktop.evaluate(`(() => {
    window.__resumedAt = 0;
    const record = () => {
      const value = ${uploadPercent};
      if (value > 0 && !window.__resumedAt) window.__resumedAt = value;
    };
    new MutationObserver(record).observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["aria-valuenow"],
    });
    return true;
  })()`);
  await addFiles(desktop, [["pattern", resumeFile.size, resumeFile.name]]);
  const resumedAt = await desktop.waitFor(
    "window.__resumedAt || false",
    "resumed progress",
    30000
  );
  assert.ok(resumedAt >= 16, `resumed from ${resumedAt}%, not from the start`);
  await desktop.waitFor(
    "[...document.querySelectorAll('.message-file .file-message-copy strong')].some((node) => node.textContent === 'resume.bin')",
    "resumed upload to finish",
    60000
  );
  await desktop.waitFor(
    "!document.querySelector('.resume-banner')",
    "banner to clear"
  );
  pass("an interrupted upload resumes after a reload");

  // An empty session nobody visits is deleted (after 30 seconds on the e2e
  // server), and the server keeps nothing about it.
  await desktop.goto(`${base}/`, "!!document.querySelector('.home-hero')");
  await desktop.click(".home-actions .button.is-primary");
  await desktop.waitFor("!!document.querySelector('.unlock-card.is-create')");
  const emptyId = await desktop.evaluate(
    "document.querySelector('.unlock-session-chip code').textContent"
  );
  await desktop.type("input[autocomplete='new-password']", password);
  await desktop.type("input[id$='-confirm']", password);
  await desktop.click(".unlock-submit");
  await desktop.waitFor(
    "!!document.querySelector('.session-empty-state')",
    "empty session",
    30000
  );
  await desktop.goto(`${base}/`, "!!document.querySelector('.home-hero')");
  const emptyRoom = await roomIdForSession(emptyId);
  await waitFor(
    async () => (await api(`rooms/${emptyRoom}`)).body?.exists === false,
    "empty session to be deleted",
    90000
  );
  assert.deepEqual((await api(`rooms/${emptyRoom}`)).body, { exists: false });

  await phone.goto(
    `${base}/s/${emptyId}`,
    "!!document.querySelector('.unlock-card.is-missing')"
  );
  const unknownId = `e2e-unused-${crypto.randomUUID().slice(0, 8)}`;
  await phone.goto(
    `${base}/s/${unknownId}`,
    "!!document.querySelector('.unlock-card.is-missing')"
  );
  await phone.click(".unlock-secondary");
  await phone.waitFor("!!document.querySelector('.unlock-card.is-create')");
  pass("a link to a session that doesn't exist explains it may be deleted");

  await desktop.goto(
    `${base}/s/${emptyId}`,
    "!!document.querySelector('.session-empty-state')"
  );
  await desktop.waitFor(
    "[...document.querySelectorAll('.feedback-toast')].some((node) => node.textContent.includes('deleted for sitting empty'))",
    "restored notice"
  );
  assert.equal((await api(`rooms/${emptyRoom}`)).body.exists, true);
  await phone.goto(
    `${base}/s/${emptyId}`,
    "!!document.querySelector('.unlock-card.is-join')"
  );
  await phone.type("input[autocomplete='current-password']", password);
  await phone.click(".unlock-submit");
  await phone.waitFor(
    "!!document.querySelector('.session-empty-state')",
    "restored session",
    30000
  );
  pass("a device that remembers a deleted session restores its password");

  await desktop.goto(
    `${base}/s/${sessionId}`,
    "!!document.querySelector('.session-message-list')"
  );

  await desktop.click("button[aria-label='More session options']");
  await desktop.click("button[aria-label='Lock session on this device']");
  await desktop.waitFor(
    "!!document.querySelector('.feedback-dialog .primary')"
  );
  await desktop.click(".feedback-dialog .primary");
  await desktop.waitFor("!!document.querySelector('.unlock-card.is-join')");
  await desktop.goto(
    `${base}/s/${sessionId}`,
    "!!document.querySelector('.unlock-card.is-join')"
  );
  const stored = await desktop.evaluate(
    "localStorage.getItem('transfer.sessions')"
  );
  assert.equal(stored.includes(password), false);
  assert.equal(JSON.parse(stored)[sessionId], undefined);
  pass("locking forgets the key on that device only");

  const phoneStorage = await phone.evaluate("JSON.stringify(localStorage)");
  assert.equal(
    phoneStorage.includes(password),
    false,
    "password is never stored"
  );
  pass("the password itself is never written to browser storage");

  const errors = browser.pages.flatMap((page) => page.errors);
  assert.deepEqual(errors, [], "no uncaught page errors");
  pass("no uncaught page errors");

  await fs.writeFile(
    path.join(artifacts, "e2e-results.json"),
    JSON.stringify({ sessionId, checks }, null, 2)
  );
  console.log(`\n${checks.length} checks passed`);
} catch (error) {
  for (const [index, page] of browser.pages.entries()) {
    await page
      .screenshot(path.join(artifacts, `e2e-failure-${index}.png`))
      .catch(() => {});
  }
  throw error;
} finally {
  await browser.close();
}
