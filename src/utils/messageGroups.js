import { dayLabel, isSameDay } from "./date.js";

// Consecutive messages from one device within this window share a header.
export const GROUP_WINDOW_MS = 5 * 60 * 1000;

function sameRun(previous, message) {
  if (!previous || !message) return false;
  const previousDate = new Date(previous.createdAt);
  const date = new Date(message.createdAt);
  return (
    previous.own === message.own &&
    (previous.sender?.id || "") === (message.sender?.id || "") &&
    (previous.sender?.name || "") === (message.sender?.name || "") &&
    isSameDay(previousDate, date) &&
    date - previousDate >= 0 &&
    date - previousDate < GROUP_WINDOW_MS
  );
}

// Lays out a message list as day dividers and messages, marking where each
// run of messages from one device starts and ends.
export function layoutMessages(messages, now = new Date()) {
  const items = [];
  messages.forEach((message, index) => {
    const previous = messages[index - 1];
    const date = new Date(message.createdAt);
    if (!previous || !isSameDay(new Date(previous.createdAt), date)) {
      items.push({
        type: "day",
        key: `day-${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`,
        label: dayLabel(date, now),
      });
    }
    items.push({
      type: "message",
      message,
      groupStart: !sameRun(previous, message),
      groupEnd: !sameRun(message, messages[index + 1]),
    });
  });
  return items;
}
