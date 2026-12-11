import assert from "node:assert/strict";
import test from "node:test";

import {
  base64ToBytes,
  base64UrlToBytes,
  bytesToBase64,
  bytesToBase64Url,
  randomBytes,
} from "../src/crypto/encoding.js";
import {
  MessageTooLargeError,
  openMessage,
  paddedLength,
  sealMessage,
} from "../src/crypto/envelope.js";
import {
  chooseChunkSize,
  createFileKey,
  decryptChunk,
  decryptStream,
  encryptChunk,
  importFileKey,
  plaintextChunkLength,
  totalChunksFor,
} from "../src/crypto/fileCrypto.js";
import {
  createKeyParameters,
  createSessionId,
  deriveSessionKeys,
  roomIdForSession,
  sessionKeysFromMaster,
} from "../src/crypto/keys.js";
import {
  ACCESS_TOKEN_PATTERN,
  CHUNK_OVERHEAD_BYTES,
  KDF_DEFAULTS,
  MESSAGE_MAX_ENVELOPE_CHARS,
  ROOM_ID_PATTERN,
  SALT_PATTERN,
} from "../src/shared/protocol.js";

// Fast parameters keep the suite quick; production uses KDF_DEFAULTS.
const fastParameters = {
  salt: bytesToBase64Url(new Uint8Array(16).fill(7)),
  kdf: { name: "PBKDF2", hash: "SHA-256", iterations: 100000 },
};

test("base64 helpers round-trip arbitrary bytes", () => {
  const bytes = randomBytes(70000);
  assert.deepEqual(base64ToBytes(bytesToBase64(bytes)), bytes);
  assert.deepEqual(base64UrlToBytes(bytesToBase64Url(bytes)), bytes);
  assert.doesNotMatch(bytesToBase64Url(bytes), /[+/=]/);
});

test("session IDs are random, readable, and map to fixed-format room IDs", async () => {
  const id = createSessionId();
  assert.match(id, /^[0-9a-hjkmnp-tv-z]{5}(-[0-9a-hjkmnp-tv-z]{5}){3}$/);
  assert.notEqual(createSessionId(), id);

  const roomId = await roomIdForSession(" atlas-review ");
  assert.match(roomId, ROOM_ID_PATTERN);
  assert.equal(roomId, await roomIdForSession("atlas-review"));
  assert.notEqual(roomId, await roomIdForSession("atlas-review-2"));
  assert.doesNotMatch(roomId, /atlas/);
});

test("new key parameters use a random salt and the default KDF", () => {
  const first = createKeyParameters();
  assert.match(first.salt, SALT_PATTERN);
  assert.deepEqual(first.kdf, KDF_DEFAULTS);
  assert.notEqual(createKeyParameters().salt, first.salt);
});

test("the same password and salt derive the same token; anything else does not", async () => {
  const keys = await deriveSessionKeys("correct horse", fastParameters);
  assert.match(keys.token, ACCESS_TOKEN_PATTERN);
  assert.equal(keys.master.byteLength, 32);

  const again = await deriveSessionKeys("correct horse", fastParameters);
  assert.equal(again.token, keys.token);
  // Composed and decomposed forms of the same text are the same password.
  const composed = await deriveSessionKeys(
    "caf\u00e9-password",
    fastParameters
  );
  const decomposed = await deriveSessionKeys(
    "cafe\u0301-password",
    fastParameters
  );
  assert.equal(composed.token, decomposed.token);

  const otherPassword = await deriveSessionKeys(
    "correct horsf",
    fastParameters
  );
  assert.notEqual(otherPassword.token, keys.token);
  const otherSalt = await deriveSessionKeys("correct horse", {
    ...fastParameters,
    salt: bytesToBase64Url(new Uint8Array(16).fill(8)),
  });
  assert.notEqual(otherSalt.token, keys.token);

  // A remembered master key reproduces the session keys without the KDF.
  const restored = await sessionKeysFromMaster(keys.master);
  assert.equal(restored.token, keys.token);
  const envelope = await sealMessage(keys.messageKey, "room", { text: "hi" });
  assert.deepEqual(await openMessage(restored.messageKey, "room", envelope), {
    text: "hi",
  });
});

test("unsupported KDF settings are refused", async () => {
  await assert.rejects(
    deriveSessionKeys("password", {
      ...fastParameters,
      kdf: { ...fastParameters.kdf, iterations: 10 },
    }),
    /unsupported key settings/
  );
});

test("message envelopes hide content and length, and reject tampering", async () => {
  const { messageKey } = await deriveSessionKeys("pw-12345678", fastParameters);
  const otherKey = (await deriveSessionKeys("pw-87654321", fastParameters))
    .messageKey;
  const payload = { type: "text", text: "the launch code is 0000" };
  const envelope = await sealMessage(messageKey, "room-a", payload);

  assert.doesNotMatch(
    Buffer.from(envelope, "base64").toString("latin1"),
    /launch/
  );
  assert.deepEqual(await openMessage(messageKey, "room-a", envelope), payload);
  assert.notEqual(await sealMessage(messageKey, "room-a", payload), envelope);

  const short = await sealMessage(messageKey, "room-a", { text: "a" });
  const longer = await sealMessage(messageKey, "room-a", {
    text: "a".repeat(400),
  });
  assert.equal(short.length, longer.length, "small messages share one size");

  await assert.rejects(openMessage(otherKey, "room-a", envelope));
  await assert.rejects(openMessage(messageKey, "room-b", envelope));
  const tampered = Buffer.from(envelope, "base64");
  tampered[40] ^= 1;
  await assert.rejects(
    openMessage(messageKey, "room-a", tampered.toString("base64"))
  );
});

test("message padding uses power-of-two buckets within the server limit", async () => {
  assert.equal(paddedLength(1), 512);
  assert.equal(paddedLength(513), 1024);
  assert.equal(paddedLength(200000), 262144);

  const { messageKey } = await deriveSessionKeys("pw-12345678", fastParameters);
  const largest = await sealMessage(messageKey, "room", {
    text: "x".repeat(256 * 1024 - 100),
  });
  assert.ok(largest.length <= MESSAGE_MAX_ENVELOPE_CHARS);
  await assert.rejects(
    sealMessage(messageKey, "room", { text: "x".repeat(256 * 1024) }),
    MessageTooLargeError
  );
});

test("chunk sizes pad small files to powers of two", () => {
  const max = 4 * 1024 * 1024;
  assert.equal(chooseChunkSize(0, max), 64 * 1024);
  assert.equal(chooseChunkSize(100, max), 64 * 1024);
  assert.equal(chooseChunkSize(70 * 1024, max), 128 * 1024);
  assert.equal(chooseChunkSize(3 * 1024 * 1024, max), max);
  assert.equal(chooseChunkSize(50 * 1024 * 1024, max), max);
  assert.equal(totalChunksFor(0, max), 1);
  assert.equal(totalChunksFor(max + 1, max), 2);
  assert.equal(plaintextChunkLength(max + 1, max, 1), 1);
});

test("file chunks round-trip and are bound to their file, position, and end", async () => {
  const key = await importFileKey(createFileKey());
  const chunkSize = 64 * 1024;
  const size = chunkSize + 1000;
  const chunk = { uploadId: "u-1", index: 1, final: true, chunkSize, size };
  const plaintext = randomBytes(1000);

  const encrypted = await encryptChunk(key, plaintext, chunk);
  assert.equal(encrypted.byteLength, chunkSize + CHUNK_OVERHEAD_BYTES);
  assert.deepEqual(await decryptChunk(key, encrypted, chunk), plaintext);

  await assert.rejects(decryptChunk(key, encrypted, { ...chunk, index: 0 }));
  await assert.rejects(
    decryptChunk(key, encrypted, { ...chunk, uploadId: "u-2" })
  );
  await assert.rejects(
    decryptChunk(key, encrypted, { ...chunk, final: false }),
    undefined,
    "a last chunk can't pass as a middle one, so truncation is detected"
  );
  const otherKey = await importFileKey(createFileKey());
  await assert.rejects(decryptChunk(otherKey, encrypted, chunk));
});

test("a ciphertext stream decrypts across arbitrary network boundaries", async () => {
  const key = await importFileKey(createFileKey());
  const chunkSize = 64 * 1024;
  const original = randomBytes(chunkSize * 2 + 123);
  const file = {
    uploadId: "upload",
    chunkSize,
    totalChunks: totalChunksFor(original.length, chunkSize),
    size: original.length,
  };
  const encrypted = [];
  for (let index = 0; index < file.totalChunks; index += 1) {
    const start = index * chunkSize;
    encrypted.push(
      await encryptChunk(key, original.subarray(start, start + chunkSize), {
        ...file,
        index,
        final: index === file.totalChunks - 1,
      })
    );
  }
  const joined = Buffer.concat(encrypted);
  const pieces = [];
  for (let offset = 0; offset < joined.length; offset += 9999) {
    pieces.push(new Uint8Array(joined.subarray(offset, offset + 9999)));
  }
  const reader = {
    read: async () =>
      pieces.length ? { done: false, value: pieces.shift() } : { done: true },
  };
  const output = [];
  for await (const plaintext of decryptStream(reader, file, key)) {
    output.push(plaintext);
  }
  assert.deepEqual(new Uint8Array(Buffer.concat(output)), original);

  const truncated = joined.subarray(0, joined.length - 1);
  const truncatedReader = {
    done: false,
    read: async function () {
      if (this.done) return { done: true };
      this.done = true;
      return { done: false, value: new Uint8Array(truncated) };
    },
  };
  await assert.rejects(async () => {
    // eslint-disable-next-line no-unused-vars
    for await (const ignored of decryptStream(truncatedReader, file, key));
  }, /ended early/);
});
