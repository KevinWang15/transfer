import assert from "node:assert/strict";
import test from "node:test";

// Node has no service workers, so downloads take the in-memory path, as in
// Safari and on iOS.
globalThis.window ??= {
  location: {
    hostname: "localhost",
    origin: "http://localhost",
    protocol: "http:",
  },
};
const { downloadFile, IN_MEMORY_WARNING_BYTES } = await import(
  "../src/services/downloader.js"
);

const message = (size) => ({
  data: {
    type: "file",
    filename: "disk.iso",
    size,
    file: { uploadId: "upload-1", key: "not-a-real-key", chunkSize: 4194304 },
  },
});

test("a large in-memory download asks first, and can be cancelled", async (t) => {
  const asked = [];
  // Nothing may be fetched before the answer.
  t.mock.method(globalThis, "fetch", () => {
    throw new Error("fetched before confirming");
  });
  const size = IN_MEMORY_WARNING_BYTES * 2;
  const result = await downloadFile({}, message(size), {
    confirmInMemory: async (bytes) => {
      asked.push(bytes);
      return false;
    },
  });
  assert.equal(result, "cancelled");
  assert.deepEqual(asked, [size]);
});

test("confirming goes ahead; files up to 1 GiB don't ask", async () => {
  for (const [size, expectedAsks] of [
    [IN_MEMORY_WARNING_BYTES * 2, 1],
    [IN_MEMORY_WARNING_BYTES, 0],
    [10 * 1024 * 1024, 0],
  ]) {
    let asks = 0;
    // Going ahead means trying to decrypt, which fails on the fake key.
    await assert.rejects(
      downloadFile({}, message(size), {
        confirmInMemory: async () => {
          asks += 1;
          return true;
        },
      })
    );
    assert.equal(asks, expectedAsks, `asked for ${size} bytes`);
  }
});
