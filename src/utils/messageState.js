// Optimistic message state: a sent text appears immediately as a local
// message, then is replaced by the server's copy when it arrives.

export const DELIVERY_STATUS = Object.freeze({
  sending: "sending",
  failed: "failed",
});

export function createPendingTextMessage({
  text,
  sender,
  clientId = crypto.randomUUID(),
  createdAt = Date.now(),
}) {
  return {
    id: `local-${clientId}`,
    clientId,
    createdAt,
    sender,
    own: true,
    deliveryStatus: DELIVERY_STATUS.sending,
    data: { type: "text", text },
  };
}

export function messagesMatch(left, right) {
  if (left.id != null && right.id != null && left.id === right.id) {
    return true;
  }
  return Boolean(
    left.clientId && right.clientId && left.clientId === right.clientId
  );
}

export function reconcileIncomingMessage(messages, incomingMessage) {
  const index = messages.findIndex((message) =>
    messagesMatch(message, incomingMessage)
  );
  if (index === -1) return [...messages, incomingMessage];
  const nextMessages = [...messages];
  nextMessages[index] = incomingMessage;
  return nextMessages;
}

// Merges freshly loaded history with local state. Keeps local messages that
// are still pending, and messages that arrived while the request was in flight.
export function reconcileMessageHistory(
  messages,
  history,
  messagesAtRequest = messages
) {
  const messagesToPreserve = messages.filter((message) => {
    const messageAtRequest = messagesAtRequest.find((candidate) =>
      messagesMatch(candidate, message)
    );
    return (
      message.deliveryStatus ||
      !messageAtRequest ||
      messageAtRequest.deliveryStatus
    );
  });

  return messagesToPreserve.reduce(
    (merged, message) =>
      merged.some((candidate) => messagesMatch(candidate, message))
        ? merged
        : [...merged, message],
    [...history]
  );
}

export function updateLocalDeliveryStatus(messages, clientId, status) {
  return messages.map((message) =>
    message.clientId === clientId && message.deliveryStatus
      ? { ...message, deliveryStatus: status }
      : message
  );
}

export function removeLocalMessage(messages, clientId) {
  return messages.filter(
    (message) => message.clientId !== clientId || message.deliveryStatus == null
  );
}
