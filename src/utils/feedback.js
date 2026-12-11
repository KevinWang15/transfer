let nextFeedbackId = 0;
const subscribers = new Set();
const bufferedEvents = [];

function publish(event) {
  if (!subscribers.size) {
    bufferedEvents.push(event);
    return;
  }
  subscribers.forEach((subscriber) => subscriber(event));
}

export function subscribeToFeedback(subscriber) {
  subscribers.add(subscriber);
  if (bufferedEvents.length) {
    bufferedEvents.splice(0).forEach((event) => subscriber(event));
  }
  return () => subscribers.delete(subscriber);
}

export function toast(message, { tone = "neutral", duration = 3200 } = {}) {
  const id = ++nextFeedbackId;
  publish({
    type: "toast",
    toast: { id, message, tone, duration: Math.max(1000, duration) },
  });
  return id;
}

export function showDialog(options) {
  return new Promise((resolve) => {
    publish({
      type: "dialog",
      dialog: {
        id: ++nextFeedbackId,
        options,
        resolve,
      },
    });
  });
}
