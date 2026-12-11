import assert from "node:assert/strict";
import test from "node:test";

import { createS3Remote } from "../server/storage/s3Remote.js";

const refused = Object.assign(new Error("Access Denied"), {
  name: "AccessDenied",
  $metadata: { httpStatusCode: 403 },
});

// A fake S3 client that refuses multi-object deletes, like Garnet.
function fakeClient({ missing = [], failing = [] } = {}) {
  const calls = [];
  return {
    calls,
    async send(command) {
      const name = command.constructor.name;
      calls.push(name);
      if (name === "DeleteObjectsCommand") throw refused;
      const { Key } = command.input;
      if (failing.includes(Key)) throw new Error("socket hang up");
      if (missing.includes(Key)) {
        throw Object.assign(new Error("gone"), {
          name: "NoSuchKey",
          $metadata: { httpStatusCode: 404 },
        });
      }
      return {};
    },
  };
}

const remoteWith = (client) =>
  createS3Remote({ bucket: "b", prefix: "p", maxConcurrency: 2, client });

test("chunk deletes fall back to single deletes when batches are refused", async () => {
  const client = fakeClient({
    missing: ["p/chunks/u/1"],
    failing: ["p/chunks/u/2"],
  });
  const remote = remoteWith(client);
  const gone = await remote.deleteChunks(["u/0", "u/1", "u/2"]);
  assert.deepEqual(
    gone,
    ["u/0", "u/1"],
    "missing counts as gone; failures wait"
  );
  assert.equal(
    client.calls.filter((c) => c === "DeleteObjectsCommand").length,
    1
  );

  // The refusal is remembered: later deletes skip the batch request.
  client.calls.length = 0;
  assert.deepEqual(await remote.deleteChunks(["u/3"]), ["u/3"]);
  assert.deepEqual(client.calls, ["DeleteObjectCommand"]);
});

test("a delete that fails for every object is reported", async () => {
  const remote = remoteWith(fakeClient({ failing: ["p/chunks/u/0"] }));
  await assert.rejects(remote.deleteChunks(["u/0"]), /socket hang up/);
});
