import { expect, test } from "vitest";
import { parseLabel, reminderLabel } from "./reminder-runs.ts";

// reminder-runs.ts's label is the only record a reminder run keeps of what it is: written
// in the user's own zone, and read back even when the run carries no label at all.

test("a one-off's day and time are written in the user's zone", () => {
  const at = Date.parse("2026-12-03T02:30:00Z");
  expect(reminderLabel("take the bins out", at, "America/Los_Angeles")).toBe(
    "take the bins out · Wed, Dec 2 at 6:30 PM",
  );
  expect(reminderLabel("take the bins out", at, "Asia/Tokyo")).toBe(
    "take the bins out · Thu, Dec 3 at 11:30 AM",
  );
});

test("a run with no label reads back as nothing, not a crash", () => {
  expect(parseLabel(undefined)).toEqual({ text: "", when: "" });
});
