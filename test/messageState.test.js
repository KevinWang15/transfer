import assert from "node:assert/strict";
import test from "node:test";

import {
  createPendingTextMessage,
  DELIVERY_STATUS,
  reconcileIncomingMessage,
  reconcileMessageHistory,
  removeLocalMessage,
  updateLocalDeliveryStatus,
} from "../src/utils/messageState.js";

const sender = { id: "device-1", name: "Chrome on Mac" };

function pendingMessage(overrides = {}) {
  return createPendingTextMessage({
    text: "Ship it",
    sender,
    clientId: "client-message-1",
    createdAt: 1234,
    ...overrides,
  });
}

function confirmedMessage(overrides = {}) {
  return {
    id: 42,
    clientId: "client-message-1",
    createdAt: 1234,
    sender,
    own: true,
    data: { type: "text", text: "Ship it" },
    ...overrides,
  };
}

test("a text message appears immediately with a sending state", () => {
  const message = pendingMessage();
  assert.equal(message.id, "local-client-message-1");
  assert.equal(message.deliveryStatus, DELIVERY_STATUS.sending);
  assert.equal(message.data.text, "Ship it");
  assert.equal(message.own, true);
  assert.match(
    createPendingTextMessage({ text: "x", sender }).clientId,
    /^[0-9a-f-]{36}$/
  );
});

test("a server event replaces its optimistic message without a duplicate", () => {
  const reconciled = reconcileIncomingMessage(
    [pendingMessage()],
    confirmedMessage()
  );
  assert.deepEqual(reconciled, [confirmedMessage()]);
  assert.deepEqual(reconcileIncomingMessage(reconciled, confirmedMessage()), [
    confirmedMessage(),
  ]);
});

test("history reconciliation keeps only local messages not yet confirmed", () => {
  const otherPending = pendingMessage({ clientId: "client-message-2" });
  const reconciled = reconcileMessageHistory(
    [pendingMessage(), otherPending],
    [confirmedMessage()]
  );
  assert.equal(reconciled.length, 2);
  assert.equal(reconciled[0].id, 42);
  assert.equal(reconciled[1].clientId, "client-message-2");
});

test("a socket confirmation that arrives during history loading is preserved", () => {
  const reconciled = reconcileMessageHistory(
    [confirmedMessage()],
    [],
    [pendingMessage()]
  );
  assert.deepEqual(reconciled, [confirmedMessage()]);
});

test("delivery updates and removal affect local messages only", () => {
  const failed = updateLocalDeliveryStatus(
    [pendingMessage(), confirmedMessage({ clientId: "client-message-1" })],
    "client-message-1",
    DELIVERY_STATUS.failed
  );
  assert.equal(failed[0].deliveryStatus, DELIVERY_STATUS.failed);
  assert.equal(failed[1].deliveryStatus, undefined);
  assert.deepEqual(removeLocalMessage(failed, "client-message-1"), [
    confirmedMessage(),
  ]);
});
