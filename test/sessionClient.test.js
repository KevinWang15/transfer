import assert from "node:assert/strict";
import test from "node:test";

import { bytesToBase64Url } from "../src/crypto/encoding.js";
import { sealMessage } from "../src/crypto/envelope.js";
import { deriveSessionKeys } from "../src/crypto/keys.js";
import SessionVault from "../src/services/vault.js";
import { CHUNK_OVERHEAD_BYTES } from "../src/shared/protocol.js";
import { describeUserAgent } from "../src/utils/device.js";
import {
  forgetSessionKey,
  KEY_STORAGE_KEY,
  listRememberedSessions,
  loadSessionKey,
  saveSessionKey,
} from "../src/utils/keyStore.js";
import { suggestPassword } from "../src/utils/password.js";
import { passwordStrength } from "../src/utils/passwordStrength.js";
import { parseSessionReference } from "../src/utils/sessionLinks.js";

function installStorage(t) {
  const values = new Map();
  const previous = globalThis.window;
  globalThis.window = {
    localStorage: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, String(value)),
      removeItem: (key) => values.delete(key),
    },
  };
  t.after(() => {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  });
  return values;
}

test("session references accept session links and bare IDs", () => {
  assert.equal(parseSessionReference(" abcde-fghij "), "abcde-fghij");
  assert.equal(
    parseSessionReference("https://transfer.example/s/abcde-fghij"),
    "abcde-fghij"
  );
  assert.equal(
    parseSessionReference(
      "https://tools.example/secure-file-transfer/s/abcde-fghij"
    ),
    "abcde-fghij",
    "links from a deployment under a base path"
  );
  assert.equal(
    parseSessionReference("https://transfer.example/s/team%20room"),
    null,
    "IDs with spaces are rejected"
  );
  for (const value of [
    "",
    "   ",
    "https://transfer.example/",
    "https://transfer.example/other/abc",
    "https://transfer.example/sessions/abc",
    "a/b",
    "x".repeat(129),
  ]) {
    assert.equal(parseSessionReference(value), null, value);
  }
});

test("remembered keys never contain the password and can be forgotten", (t) => {
  const values = installStorage(t);
  const record = {
    master: bytesToBase64Url(new Uint8Array(32).fill(1)),
    salt: bytesToBase64Url(new Uint8Array(16).fill(2)),
    kdf: { name: "PBKDF2", hash: "SHA-256", iterations: 600000 },
  };

  assert.equal(saveSessionKey("room-a", record), true);
  assert.equal(saveSessionKey("room-b", record, { remember: false }), false);
  assert.deepEqual(Object.keys(JSON.parse(values.get(KEY_STORAGE_KEY))), [
    "room-a",
  ]);
  assert.equal(loadSessionKey("room-a").remembered, true);
  assert.equal(loadSessionKey("room-b").remembered, false, "page memory only");
  assert.deepEqual(
    listRememberedSessions().map((entry) => entry.sessionId),
    ["room-a"]
  );

  forgetSessionKey("room-a");
  forgetSessionKey("room-b");
  assert.equal(loadSessionKey("room-a"), null);
  assert.equal(loadSessionKey("room-b"), null);

  values.set(KEY_STORAGE_KEY, "not json");
  assert.equal(loadSessionKey("room-a"), null);
  assert.deepEqual(listRememberedSessions(), []);
});

test("the vault decrypts records and refuses file metadata for another blob", async () => {
  const parameters = {
    salt: bytesToBase64Url(new Uint8Array(16).fill(9)),
    kdf: { name: "PBKDF2", hash: "SHA-256", iterations: 100000 },
  };
  const keys = await deriveSessionKeys("vault password", parameters);
  const device = { id: "device-1", name: "Firefox on Mac" };
  const vault = new SessionVault({
    sessionId: "s",
    roomId: "room",
    messageKey: keys.messageKey,
    token: keys.token,
    device,
  });

  const text = await vault.openRecord({
    id: 1,
    kind: "text",
    envelope: await vault.sealText("hello"),
    createdAt: 5,
  });
  assert.equal(text.data.text, "hello");
  assert.equal(text.own, true);
  assert.equal(text.sender.name, "Firefox on Mac");

  const file = {
    name: "report.pdf",
    size: 1000,
    mime: "application/pdf",
    uploadId: "11111111-1111-4111-8111-111111111111",
    chunkSize: 65536,
    totalChunks: 1,
    key: "key",
  };
  const envelope = await vault.sealFile(file);
  const blobSize = 65536 + CHUNK_OVERHEAD_BYTES;
  const opened = await vault.openRecord({
    id: 2,
    kind: "file",
    envelope,
    blob: { id: file.uploadId, size: blobSize },
    createdAt: 6,
  });
  assert.equal(opened.data.filename, "report.pdf");
  assert.equal(opened.data.file.uploadId, file.uploadId);

  const swapped = await vault.openRecord({
    id: 3,
    kind: "file",
    envelope,
    blob: { id: "22222222-2222-4222-8222-222222222222", size: blobSize },
    createdAt: 7,
  });
  assert.equal(swapped.data.type, "undecryptable");

  const wrongKind = await vault.openRecord({
    id: 4,
    kind: "text",
    envelope,
    createdAt: 8,
  });
  assert.equal(wrongKind.data.type, "undecryptable");

  const otherKeys = await deriveSessionKeys("other password", parameters);
  const foreign = await vault.openRecord({
    id: 5,
    kind: "text",
    envelope: await sealMessage(otherKeys.messageKey, "room", {
      type: "text",
      text: "hi",
    }),
    createdAt: 9,
  });
  assert.equal(foreign.data.type, "undecryptable");
});

test("device names describe the browser and platform", () => {
  assert.equal(
    describeUserAgent(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"
    ),
    "Safari on iPhone"
  );
  assert.equal(
    describeUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36 Edg/140.0"
    ),
    "Edge on Windows"
  );
  assert.equal(
    describeUserAgent(
      "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0"
    ),
    "Firefox on Linux"
  );
  assert.equal(describeUserAgent(""), "Browser");
});

test("suggested passwords are long, unambiguous, and rated strong", () => {
  const suggestions = new Set(Array.from({ length: 50 }, suggestPassword));
  assert.equal(suggestions.size, 50);
  for (const password of suggestions) {
    assert.match(
      password,
      /^[a-hjkmnp-zA-HJ-NP-Z2-9]{5}(-[a-hjkmnp-zA-HJ-NP-Z2-9]{5}){3}$/
    );
    assert.equal(passwordStrength(password).score, 4);
  }
});

test("password strength catches common and patterned passwords", () => {
  assert.equal(passwordStrength("").score, 0);
  assert.equal(passwordStrength("short").score, 1);
  for (const weak of [
    "12345678",
    "password1",
    "qwertyuiop",
    "aaaaaaaa",
    "abcd1234",
    "longpassword",
  ]) {
    assert.equal(passwordStrength(weak).score, 1, weak);
  }
  assert.match(passwordStrength("12345678").label, /used password/);
  assert.equal(passwordStrength("Summer2024!").score, 2);
  assert.ok(
    passwordStrength("mysession-abc", ["mysession-abc"]).score <= 1,
    "a password made from the session ID is weak"
  );
  for (const strong of [
    "correct horse battery staple",
    "orbit-velvet-42-lantern",
    "hJ7#kq92!xLm",
  ]) {
    assert.equal(passwordStrength(strong).score, 4, strong);
  }
});
