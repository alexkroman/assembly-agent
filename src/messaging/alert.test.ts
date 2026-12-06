import { createToolContext, createWorkflowContext, runTool } from "@alexkroman1/aai/testing";
import { installStubFetchRoutes, installStubWorkflows } from "@alexkroman1/aai/testing/vitest";
import { describe, expect, test } from "vitest";
import { alert } from "#src/shared.ts";
import alertMe from "../../tools/alert_me.ts";
import { alertFlow, MAX_FIRES } from "../../workflows/alert.ts";

const LA = "America/Los_Angeles";
const base = {
  clientId: "u_me",
  condition: "rain tomorrow",
  firstCheckAt: Date.UTC(2026, 11, 2, 3, 0),
  tz: LA,
};

describe("the alert run", () => {
  test("says nothing when the condition doesn't hold", async () => {
    const ctx = createWorkflowContext({
      runSteps: false,
      results: { check: { met: false, say: "" } },
    });
    expect(await alertFlow({ ...base, days: 1 }, ctx)).toEqual({ fired: 0 });
    expect(ctx.steps.map((s) => s.name)).toEqual(["check"]);
  });

  test("says it when it holds, checking each day, at most three times", async () => {
    const met = { met: true, say: "Heads up: rain tomorrow." };
    const results = Object.fromEntries(
      ["check", ...Array.from({ length: 6 }, (_, i) => `check-${i + 1}`)].map((n) => [n, met]),
    );
    const ctx = createWorkflowContext({ runSteps: false, results });
    expect(await alertFlow({ ...base, days: 7 }, ctx)).toEqual({ fired: MAX_FIRES });
    expect(ctx.steps.filter((s) => s.name.startsWith("check"))).toHaveLength(MAX_FIRES);
    expect(ctx.slept).toHaveLength(MAX_FIRES);
  });
});

test("alert_me starts a run for this user, with their location and zone", async () => {
  installStubFetchRoutes({
    "GET supabase.test": {
      body: [
        { key: "timezone", value: LA },
        { key: "home_address", value: "742 Evergreen Terrace" },
      ],
    },
  });
  const workflows = installStubWorkflows({ runId: "wrun_a" });
  const ctx = createToolContext({
    env: { SUPABASE_URL: "http://supabase.test", SUPABASE_SECRET_KEY: "sb_secret_test" },
    clientId: "u_me",
    workflows,
  });
  const out = await runTool(
    alertMe,
    { condition: "rain in the forecast for tomorrow", check_at: "19:00", days: 1 },
    ctx,
  );
  expect(out).toMatchObject({ watching: "rain in the forecast for tomorrow" });
  expect(workflows.start).toHaveBeenCalledWith(
    alert,
    expect.objectContaining({
      clientId: "u_me",
      days: 1,
      location: "742 Evergreen Terrace",
      tz: LA,
    }),
    expect.objectContaining({ label: expect.stringMatching(/^Alert if /) }),
  );
});
