import { describe, expect, test } from "vitest";

// The remind run's loop. The wall-clock arithmetic it steps by (nextOccurrence,
// firstOccurrence: DST, weekdays) is the SDK's and is tested there.
const LA = "America/Los_Angeles";
// Friday 2026-12-04, 8:00 AM in LA (16:00 UTC).
const FRI_8AM = Date.UTC(2026, 11, 4, 16, 0);

describe("the remind run", () => {
  test("a one-off says itself once; a repeat says itself again and again", async () => {
    const { createWorkflowContext } = await import("@alexkroman1/aai/testing");
    const { remindFlow, MAX_OCCURRENCES } = await import("../../workflows/remind.ts");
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
