import assert from "node:assert/strict";
import test from "node:test";

import { backoffDelay, retryable, withRetry } from "../src/utils/retry.js";
import { parseRange, sliceRange } from "../server/utils/range.js";

test("transfers retry until they've failed for the whole patience window", async () => {
  let clock = 0;
  let calls = 0;
  const waits = [];
  const result = await withRetry(
    async () => {
      calls += 1;
      if (calls < 30) throw Object.assign(new Error("offline"), { status: 0 });
      return "done";
    },
    {
      patienceMs: 10 * 60 * 1000,
      now: () => clock,
      wait: async (ms) => {
        waits.push(ms);
        clock += ms;
      },
    }
  );
  assert.equal(result, "done");
  assert.equal(calls, 30, "far more than a fixed handful of attempts");
  assert.ok(Math.max(...waits) <= 15250, "backoff is capped");

  clock = 0;
  await assert.rejects(
    withRetry(
      async () => {
        throw Object.assign(new Error("down"), { status: 503 });
      },
      {
        patienceMs: 60 * 1000,
        now: () => clock,
        wait: async (ms) => {
          clock += ms;
        },
      }
    ),
    /down/
  );
  assert.ok(clock >= 60 * 1000 && clock < 90 * 1000);
});

test("client errors fail at once; Retry-After stretches the backoff", async () => {
  let calls = 0;
  await assert.rejects(
    withRetry(
      async () => {
        calls += 1;
        throw Object.assign(new Error("forbidden"), { status: 403 });
      },
      { wait: async () => {} }
    )
  );
  assert.equal(calls, 1);
  assert.equal(retryable({ status: 429 }), true);
  assert.equal(retryable({ status: 404 }), false);
  assert.ok(backoffDelay(0, 10) >= 10000);
});

test("byte ranges parse like HTTP and slice chunk sequences", async () => {
  assert.equal(parseRange(undefined, 100), null);
  assert.equal(
    parseRange("bytes=0-1,5-6", 100),
    null,
    "multiple ranges: full response"
  );
  assert.deepEqual(parseRange("bytes=10-", 100), { start: 10, end: 99 });
  assert.deepEqual(parseRange("bytes=10-19", 100), { start: 10, end: 19 });
  assert.deepEqual(parseRange("bytes=90-500", 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange("bytes=-5", 100), { start: 95, end: 99 });
  assert.throws(() => parseRange("bytes=100-", 100), /outside the file/);

  const pieces = async function* () {
    for (let index = 2; index < 5; index += 1) yield Buffer.alloc(10, index);
  };
  const parts = [];
  for await (const part of sliceRange(pieces(), {
    offset: 20,
    start: 25,
    end: 34,
  })) {
    parts.push(part);
  }
  assert.deepEqual(
    Buffer.concat(parts),
    Buffer.concat([Buffer.alloc(5, 2), Buffer.alloc(5, 3)])
  );
});
