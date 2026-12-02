import { createRecordingWorkflows, createToolContext, runTool } from "@alexkroman1/aai/testing";
import { installStubWorkflows } from "@alexkroman1/aai/testing/vitest";
import { afterEach, describe, expect, test, vi } from "vitest";
import { remind } from "./shared.ts";
import { installFetchRoutes } from "./test-fetch.ts";
import cancelReminders from "./tools/cancel_reminders.ts";
import listReminders from "./tools/list_reminders.ts";
import remindMe from "./tools/remind_me.ts";
import textMe from "./tools/text_me.ts";
import { firstOccurrence } from "./workflows/remind.ts";

// Repeating reminders through the tool (their schedule said back, their zone carried into
// the run), and the edges of the reminder and text tools: no session user, nothing
// pending, and a profile or texting service that fails. A failure must never read as
// done: no reminder started on a bad request, no text sent when its count can't be kept.

const LA = "America/Los_Angeles";
const env = { SUPABASE_URL: "http://supabase.test", SUPABASE_SECRET_KEY: "sb-test" };
// Monday 2026-09-28, 2 PM in Los Angeles.
const NOW = new Date(Date.UTC(2026, 8, 28, 21, 0));

/** A profile table answering for one user only. */
function profile(rows: { key: string; value: string }[], owner = "u_sam") {
  return installFetchRoutes({
    "GET supabase.test": (req) => ({
      body: req.searchParams.get("client_id") === `eq.${owner}` ? rows : [],
    }),
  });
}

describe("remind_me, repeating", () => {
  afterEach(() => vi.useRealTimers());

  test("every Monday at 8, in their zone: starts on the named day and carries the zone", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    profile([{ key: "timezone", value: LA }]);
    const workflows = installStubWorkflows();
    const ctx = createToolContext({ clientId: "u_sam", env, workflows });
    const out = await runTool(
      remindMe,
      { text: "take out the bins", at: "08:00", repeat: "weekly", weekday: "monday" },
      ctx,
    );
    const firstMonday = Date.UTC(2026, 9, 5, 15, 0);
    expect(out).toEqual({
      scheduled: true,
      text: "take out the bins",
      repeats: "every Monday, starting Monday, October 5 at 8 AM",
    });
    expect(workflows.start).toHaveBeenCalledWith(
      remind,
      {
        clientId: "u_sam",
        text: "take out the bins",
        dueAt: firstMonday,
        repeat: "weekly",
        tz: LA,
      },
      { key: "u_sam", label: "take out the bins · every Monday at 8 AM" },
    );
  });

  test("daily, weekdays and a weekly with no day each say their schedule", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    profile([]);
    const workflows = installStubWorkflows();
    const ctx = createToolContext({ clientId: "u_sam", env, workflows });
    const said = async (repeat: "daily" | "weekdays" | "weekly") =>
      String(
        (
          (await runTool(remindMe, { text: "meds", at: "08:00", repeat }, ctx)) as {
            repeats?: unknown;
          }
        ).repeats,
      );
    expect(await said("daily")).toMatch(/^every day, starting /);
    expect(await said("weekdays")).toMatch(/^every weekday, starting /);
    expect(await said("weekly")).toMatch(/^every week, starting /);
    // No zone saved: the run carries none, and follows the server's clock.
    expect(workflows.start).toHaveBeenCalledWith(
      remind,
      { clientId: "u_sam", text: "meds", dueAt: expect.any(Number), repeat: "daily" },
      { key: "u_sam", label: "meds · every day at 8 AM" },
    );
  });

  test("a repeat given only a duration, or no time at all, is refused and starts nothing", async () => {
    const workflows = installStubWorkflows();
    const ctx = createToolContext({ clientId: "u_sam", workflows });
    expect(
      await runTool(remindMe, { text: "stretch", in_seconds: 600, repeat: "daily" }, ctx),
    ).toEqual({ error: "A repeating reminder needs a time of day, like 8 AM." });
    expect(await runTool(remindMe, { text: "stretch", repeat: "daily" }, ctx)).toEqual({
      error: "Say when: a time of day or how long from now.",
    });
    expect(workflows.start).not.toHaveBeenCalled();
  });

  test("a daily first occurrence is simply the next time it is due", () => {
    const due = Date.UTC(2026, 11, 5, 16, 0);
    expect(firstOccurrence(due, "daily", LA)).toBe(due);
    expect(firstOccurrence(due, "weekly", LA)).toBe(due);
  });
});

describe("list_reminders and cancel_reminders without a speaker", () => {
  const world = () => installStubWorkflows();

  test("a session with no client id lists nothing and cancels nothing", async () => {
    const workflows = world();
    const ctx = createToolContext({ workflows });
    expect(await runTool(listReminders, {}, ctx)).toEqual({ reminders: [] });
    expect(await runTool(cancelReminders, { all: true }, ctx)).toEqual({ cancelled: 0 });
    expect(workflows.find).not.toHaveBeenCalled();
    expect(workflows.cancelAll).not.toHaveBeenCalled();
  });

  test("naming a reminder when none is pending says so and cancels nothing", async () => {
    const workflows = createRecordingWorkflows({ workflows: { remind }, runs: [] });
    const ctx = createToolContext({ clientId: "kitchen", workflows });
    expect(await runTool(cancelReminders, { which: "plumber" }, ctx)).toEqual({
      cancelled: 0,
      note: "They have no reminders pending.",
    });
    expect(workflows.cancelled).toEqual([]);
  });
});

describe("text_me, when something is missing or fails", () => {
  const PHONE = "+15035550100";
  const textEnv = { ...env, TEXTBELT_KEY: "tb-test" };
  const asSam = (e: Record<string, string> = textEnv) =>
    createToolContext({ clientId: "u_sam", env: e });

  function backend(
    rows: { key: string; value: string }[],
    { save = 201, textbelt = { success: true, textId: "t1" } as object } = {},
  ) {
    return installFetchRoutes({
      "GET supabase.test": (req) => ({
        body: req.searchParams.get("client_id") === "eq.u_sam" ? rows : [],
      }),
      "POST supabase.test": { status: save, body: save >= 400 ? { message: "db down" } : [] },
      "https://textbelt.com/text": { body: textbelt },
    });
  }

  test("a server with no texting key says so and texts no one", async () => {
    const net = backend([{ key: "phone", value: PHONE }]);
    const out = await runTool(textMe, { message: "hi" }, asSam(env));
    expect(out).toEqual({ error: "Texting isn't set up on this server." });
    expect(net.to("https://textbelt.com/text")).toEqual([]);
  });

  test("a day's count that can't be read starts again from one", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const net = backend([
      { key: "phone", value: PHONE },
      { key: "texts_today", value: `${today}:garbled` },
    ]);
    expect(await runTool(textMe, { message: "hi" }, asSam())).toMatchObject({ sent: true });
    expect(JSON.stringify(net.to("POST supabase.test")[0]?.body)).toContain(`${today}:1`);
  });

  test("when the count can't be saved, nothing is sent (the cap fails closed)", async () => {
    const net = backend([{ key: "phone", value: PHONE }], { save: 500 });
    expect(await runTool(textMe, { message: "hi" }, asSam())).toEqual({
      error: "Texting is unavailable right now. Offer to email it.",
    });
    expect(net.to("https://textbelt.com/text")).toEqual([]);
  });

  test("a text the service refuses is reported as not sent", async () => {
    const net = backend([{ key: "phone", value: PHONE }], {
      textbelt: { success: false, error: "Out of quota" },
    });
    const out = await runTool(textMe, { message: "hi" }, asSam());
    expect(String((out as { error?: unknown }).error)).toMatch(/^The text didn't go: /);
    expect(out).not.toHaveProperty("sent");
    expect(net.to("https://textbelt.com/text")).toHaveLength(1);
  });
});
