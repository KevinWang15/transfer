import assert from "node:assert/strict";
import test from "node:test";

import { dayLabel, formatDuration, isSameDay } from "../src/utils/date.js";
import { layoutMessages } from "../src/utils/messageGroups.js";

test("day labels read naturally for recent days and fall back to dates", () => {
  const now = new Date(2026, 11, 12, 9, 30);
  assert.equal(dayLabel(new Date(2026, 11, 12, 0, 5), now), "Today");
  assert.equal(dayLabel(new Date(2026, 11, 11, 23, 59), now), "Yesterday");
  const weekday = new Intl.DateTimeFormat(undefined, {
    weekday: "long",
  }).format(new Date(2026, 11, 8));
  assert.equal(dayLabel(new Date(2026, 11, 8, 12), now), weekday);
  assert.doesNotMatch(dayLabel(new Date(2026, 10, 30), now), /2026/);
  assert.match(dayLabel(new Date(2025, 11, 30), now), /2025/);
  assert.equal(
    isSameDay(new Date(2026, 0, 1, 0), new Date(2026, 0, 1, 23)),
    true
  );
});

test("durations read in their largest whole unit", () => {
  assert.equal(formatDuration(86400 * 7), "7 days");
  assert.equal(formatDuration(86400), "1 day");
  assert.equal(formatDuration(7200), "2 hours");
  assert.equal(formatDuration(90), "2 minutes");
  assert.equal(formatDuration(30), "30 seconds");
});

test("messages group into runs per device, split by day and by gaps", () => {
  const now = new Date(2026, 11, 12, 18, 0);
  const phone = { id: "phone", name: "Safari on iPhone" };
  const laptop = { id: "laptop", name: "Chrome on macOS" };
  const at = (day, hour, minute) =>
    new Date(2026, 11, day, hour, minute).getTime();
  const messages = [
    { id: 1, own: false, sender: phone, createdAt: at(11, 23, 58) },
    { id: 2, own: false, sender: phone, createdAt: at(12, 0, 1) },
    { id: 3, own: false, sender: phone, createdAt: at(12, 0, 3) },
    { id: 4, own: true, sender: laptop, createdAt: at(12, 0, 4) },
    { id: 5, own: true, sender: laptop, createdAt: at(12, 0, 20) },
  ];
  const layout = layoutMessages(messages, now).map((item) =>
    item.type === "day"
      ? item.label
      : `${item.message.id}${item.groupStart ? "<" : ""}${
          item.groupEnd ? ">" : ""
        }`
  );
  assert.deepEqual(layout, [
    "Yesterday",
    "1<>",
    "Today",
    "2<",
    "3>",
    "4<>",
    "5<>",
  ]);
  assert.deepEqual(layoutMessages([], now), []);
});
