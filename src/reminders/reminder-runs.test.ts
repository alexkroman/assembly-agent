import { expect, test } from "vitest";
import { reminderRun } from "./reminder-runs.ts";

// reminder-runs.ts's label and meta are what a reminder run keeps of what it is: written in
// the user's own zone.

test("a one-off's day and time are written in the user's zone", () => {
  const at = Date.parse("2026-12-03T02:30:00Z");
  expect(reminderRun("take the bins out", at, "America/Los_Angeles").label).toBe(
    "take the bins out · Wed, Dec 2 at 6:30 PM",
  );
  expect(reminderRun("take the bins out", at, "Asia/Tokyo").label).toBe(
    "take the bins out · Thu, Dec 3 at 11:30 AM",
  );
});
