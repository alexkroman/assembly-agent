import { civilDateIn, clockTimeIn } from "@alexkroman1/aai/experimental";
import { describe, expect, test } from "vitest";
import { firstOccurrence, nextOccurrence } from "./workflows/remind.ts";

// Repeating reminders keep their wall-clock time in the user's zone, across DST.
const LA = "America/Los_Angeles";
// Friday 2026-12-04, 8:00 AM in LA (16:00 UTC).
const FRI_8AM = Date.UTC(2026, 11, 4, 16, 0);

describe("recurring reminders", () => {
  test("daily: the same time tomorrow", () => {
    const next = nextOccurrence(FRI_8AM, "daily", LA);
    expect(civilDateIn(next, LA)).toBe("2026-12-05");
    expect(clockTimeIn(next, LA)).toBe("08:00");
  });

  test("weekdays: Friday's next is Monday", () => {
    expect(civilDateIn(nextOccurrence(FRI_8AM, "weekdays", LA), LA)).toBe("2026-12-07");
  });

  test("weekly: a week later; the first one lands on the named day", () => {
    expect(civilDateIn(nextOccurrence(FRI_8AM, "weekly", LA), LA)).toBe("2026-12-11");
    expect(civilDateIn(firstOccurrence(FRI_8AM, "weekly", LA, "tuesday"), LA)).toBe("2026-12-08");
    // "every weekday" starting on a Saturday begins Monday.
    const sat = Date.UTC(2026, 11, 5, 16, 0);
    expect(civilDateIn(firstOccurrence(sat, "weekdays", LA), LA)).toBe("2026-12-07");
  });

  test("8 AM stays 8 AM across the spring DST change", () => {
    // Sat 2027-03-13 8 AM PST -> Sun 2027-03-14 is PDT.
    const before = Date.UTC(2027, 2, 13, 16, 0);
    const after = nextOccurrence(before, "daily", LA);
    expect(civilDateIn(after, LA)).toBe("2027-03-14");
    expect(clockTimeIn(after, LA)).toBe("08:00");
    expect(after - before).toBe(23 * 60 * 60 * 1000);
  });
});

describe("the remind run", () => {
  test("a one-off says itself once; a repeat says itself again and again", async () => {
    const { createWorkflowContext } = await import("@alexkroman1/aai/testing");
    const { remindFlow, MAX_OCCURRENCES } = await import("./workflows/remind.ts");
    const once = createWorkflowContext({ runSteps: false });
    await remindFlow({ clientId: "u_me", text: "stretch", dueAt: FRI_8AM }, once);
    expect(once.steps.map((s) => s.name)).toEqual(["deliver"]);
    expect(once.slept).toHaveLength(1);
    const daily = createWorkflowContext({ runSteps: false });
    await remindFlow(
      { clientId: "u_me", text: "meds", dueAt: FRI_8AM, repeat: "daily", tz: LA },
      daily,
    );
    const names = daily.steps.map((s) => s.name);
    // One name, said MAX_OCCURRENCES times: the journal keys each by its occurrence.
    expect(new Set(names)).toEqual(new Set(["deliver"]));
    expect(names).toHaveLength(MAX_OCCURRENCES);
    expect(daily.slept).toHaveLength(MAX_OCCURRENCES);
  });
});
