import { createToolContext, createWorkflowContext, runTool } from "@alexkroman1/aai/testing";
import {
  installStubClientInbox,
  installStubFetchRoutes,
  installStubStepDelegate,
  installStubWorkflows,
} from "@alexkroman1/aai/testing/vitest";
import { describe, expect, test, vi } from "vitest";
import { installNoticeWorld, noticesOf } from "../../test/helpers/notices.ts";
import {
  installFakeSupabase,
  profileRows,
  SUPABASE_ENV,
  stubSupabaseEnv,
} from "../../test/helpers/supabase.ts";
import alertMe from "../../tools/alert_me.ts";
import { alertFlow } from "../../workflows/alert.ts";
import { alert } from "../shared.ts";

// The alert run with its checker actually asked (a stubbed subagent): what it's told
// (the condition, the time where they are, where), and that only a "met" verdict with
// words is ever queued, for this user's own live agent to word. Plus alert_me's edges: no speaker, no
// profile, a multi-day window.

const LA = "America/Los_Angeles";
const firstCheckAt = Date.UTC(2026, 11, 2, 3, 0);
const env = { ...SUPABASE_ENV };

describe("the alert checker", () => {
  test("is handed their notification preferences when they've written any", async () => {
    stubSupabaseEnv();
    const prefs = "# Notifications\n\n## How\n\n- Keep it to one short sentence\n";
    installFakeSupabase({
      memory_files: [{ client_id: "u_me", path: "NOTIFICATIONS.md", content: prefs }],
    });
    installStubClientInbox();
    const delegate = installStubStepDelegate({ reply: JSON.stringify({ met: false, say: "" }) });
    await alertFlow(
      { clientId: "u_me", condition: "snow", firstCheckAt, days: 1 },
      createWorkflowContext(),
    );
    expect(delegate.calls[0]?.options.context).toContain(
      `Their notification preferences (NOTIFICATIONS.md):\n${prefs.trim()}`,
    );
    vi.unstubAllEnvs();
  });

  test("preferences that can't be read never stop an alert they asked for", async () => {
    stubSupabaseEnv();
    const db = installFakeSupabase({}, [
      (req) =>
        req.method === "GET" && req.pathname.endsWith("/memory_files")
          ? { status: 500, body: { message: "down" } }
          : undefined,
    ]);
    installStubClientInbox();
    const delegate = installStubStepDelegate({
      reply: JSON.stringify({ met: true, say: "It's snowing." }),
    });
    const out = await alertFlow(
      { clientId: "u_me", condition: "snow", firstCheckAt, days: 1 },
      createWorkflowContext({ runId: "wrun_np" }),
    );
    expect(out).toEqual({ fired: 1 });
    expect(delegate.calls[0]?.options.context).not.toContain("NOTIFICATIONS.md");
    expect(noticesOf(db)).toEqual([
      expect.objectContaining({ id: "wrun_np:tell#0", event: "alert", text: "It's snowing." }),
    ]);
    vi.unstubAllEnvs();
  });

  test("is told the condition, the local time and where, and a met verdict is queued", async () => {
    const { speech, notices } = installNoticeWorld();
    const delegate = installStubStepDelegate({
      reply: JSON.stringify({ met: true, say: "  Heads up: rain tomorrow in Portland.  " }),
    });
    const out = await alertFlow(
      {
        clientId: "u_me",
        condition: "rain tomorrow",
        firstCheckAt,
        days: 1,
        location: "Portland, OR",
        tz: LA,
      },
      createWorkflowContext({ runId: "wrun_al" }),
    );
    expect(out).toEqual({ fired: 1 });
    const [call] = delegate.calls;
    expect(call?.subagent.name).toBe("alert_checker");
    expect(call?.task).toBe("The condition: rain tomorrow");
    // 03:00 UTC on Dec 2 is the evening of Dec 1 in Los Angeles.
    expect(call?.options.context).toContain("December 1, 2026");
    expect(call?.options.context).toContain(`(${LA})`);
    expect(call?.options.context).toContain("Where: Portland, OR.");
    expect(notices()).toEqual([
      expect.objectContaining({
        client_id: "u_me",
        id: "wrun_al:tell#0",
        event: "alert",
        text: "Heads up: rain tomorrow in Portland.",
        data: { condition: "rain tomorrow" },
      }),
    ]);
    // Queued for the live agent to word: nothing is synthesized here.
    expect(speech.calls).toEqual([]);
  });

  test("not met, or met with nothing to say: nothing is queued", async () => {
    const { inbox, notices } = installNoticeWorld();
    const verdicts = [
      { met: false, say: "" },
      { met: true, say: "   " },
    ];
    const delegate = installStubStepDelegate({
      reply: () => JSON.stringify(verdicts.shift() ?? { met: false, say: "" }),
    });
    const ctx = createWorkflowContext();
    const out = await alertFlow(
      { clientId: "u_me", condition: "below freezing", firstCheckAt, days: 2 },
      ctx,
    );
    expect(out).toEqual({ fired: 0 });
    expect(inbox.calls).toEqual([]);
    expect(notices()).toEqual([]);
    expect(delegate.calls).toHaveLength(2);
    // With no zone or place known, neither is invented.
    expect(delegate.calls[0]?.options.context).not.toMatch(/Where:|\(/);
    expect(ctx.slept).toHaveLength(2);
  });

  test("no verdict counts as not met, and is logged rather than silent", async () => {
    const { inbox, notices } = installNoticeWorld();
    installStubStepDelegate({ reply: "It might rain, hard to say." });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const out = await alertFlow(
      { clientId: "u_me", condition: "rain", firstCheckAt, days: 1 },
      createWorkflowContext(),
    );
    expect(out).toEqual({ fired: 0 });
    expect(inbox.calls).toEqual([]);
    expect(notices()).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      "Alert check got no verdict",
      expect.objectContaining({ condition: "rain", text: "It might rain, hard to say." }),
    );
    warn.mockRestore();
  });

  test("a window asked for beyond the limit is cut to it, and zero days still checks once", async () => {
    const ctx = createWorkflowContext({
      runSteps: false,
      results: { check: { met: false, say: "" } },
    });
    await alertFlow({ clientId: "u_me", condition: "snow", firstCheckAt, days: 0 }, ctx);
    expect(ctx.slept).toHaveLength(1);
    const long = createWorkflowContext({
      runSteps: false,
      results: { check: { met: false, say: "" } },
    });
    await alertFlow({ clientId: "u_me", condition: "snow", firstCheckAt, days: 99 }, long);
    expect(long.slept).toHaveLength(14);
  });
});

describe("alert_me", () => {
  test("with no signed-in speaker, nothing is started", async () => {
    const workflows = installStubWorkflows();
    const out = await runTool(
      alertMe,
      { condition: "rain tomorrow", check_at: "19:00", days: 1 },
      createToolContext({ env, workflows }),
    );
    expect(out).toHaveProperty("error");
    expect(workflows.start).not.toHaveBeenCalled();
  });

  test("a profile that can't be read still starts it, with no place or zone invented", async () => {
    installStubFetchRoutes({ "GET supabase.test": { status: 500, body: { message: "down" } } });
    const workflows = installStubWorkflows();
    const out = await runTool(
      alertMe,
      { condition: "rain this week", check_at: "07:00", days: 7 },
      createToolContext({ env, clientId: "u_me", workflows }),
    );
    expect(out).toMatchObject({ watching: "rain this week", until: expect.any(String) });
    // Exactly these fields: no location or tz key at all.
    expect(workflows.start).toHaveBeenCalledWith(
      alert,
      { clientId: "u_me", condition: "rain this week", firstCheckAt: expect.any(Number), days: 7 },
      { key: "u_me", label: "Alert if rain this week" },
    );
  });

  test("a time that isn't a clock time starts nothing", async () => {
    installFakeSupabase();
    const workflows = installStubWorkflows();
    const ctx = createToolContext({ env, clientId: "u_me", workflows });
    // Through the SDK, as the model calls it: the time can't be placed, so it's asked for.
    const out = await runTool(
      alertMe,
      { condition: "rain tomorrow", check_at: "7pm", days: 1 },
      ctx,
    );
    expect(out).toMatchObject({ error: "Say when to check, like 7 PM." });
    expect(workflows.start).not.toHaveBeenCalled();
  });

  test("the live location wins over the home address", async () => {
    installFakeSupabase({
      profile: profileRows("u_me", { home_address: "742 Evergreen Terrace" }),
    });
    const workflows = installStubWorkflows();
    await runTool(
      alertMe,
      { condition: "rain tomorrow", check_at: "19:00", days: 1 },
      createToolContext({ env, clientId: "u_me", clientLocation: "Seattle, WA", workflows }),
    );
    expect(workflows.start).toHaveBeenCalledWith(
      alert,
      expect.objectContaining({ location: "Seattle, WA", days: 1 }),
      expect.objectContaining({ key: "u_me" }),
    );
  });
});
