import {
  createRecordingWorkflows,
  createRunSnapshot,
  createToolContext,
  createWorkflowContext,
  runTool,
} from "@alexkroman1/aai/testing";
import { installStubClientInbox, installStubWorkflows } from "@alexkroman1/aai/testing/vitest";
import { afterEach, describe, expect, test, vi } from "vitest";
import { MAX_REMINDER_MS, remind, reminderDueAt } from "#src/shared.ts";
import { installNoticeWorld, noticesOf } from "#test/helpers/notices.ts";
import cancelReminders from "../../tools/cancel_reminders.ts";
import listReminders from "../../tools/list_reminders.ts";
import remindMe from "../../tools/remind_me.ts";
import { remindFlow } from "../../workflows/remind.ts";
import { matchReminders, reminderRun } from "./reminder-runs.ts";

// 2026-09-28 14:00 local: the agent's clock is the home's.
const NOW = new Date(2026, 8, 28, 14, 0, 0);

describe("reminderDueAt", () => {
  test("a duration counts from now", () => {
    expect(reminderDueAt(NOW, { inSeconds: 90 })).toBe(NOW.getTime() + 90_000);
  });

  test("a clock time is today when it is still ahead, tomorrow when it has passed", () => {
    expect(reminderDueAt(NOW, { at: "17:00" })).toBe(new Date(2026, 8, 28, 17, 0).getTime());
    expect(reminderDueAt(NOW, { at: "09:30" })).toBe(new Date(2026, 8, 29, 9, 30).getTime());
    expect(reminderDueAt(NOW, { at: "14:00" })).toBe(new Date(2026, 8, 29, 14, 0).getTime());
  });

  test("nothing usable is undefined", () => {
    // "9:30" too: isClockTime wants it zero-padded, as the tool's clockTime field says.
    for (const at of [undefined, "", "5pm", "9:30", "24:00", "12:60"]) {
      expect.soft(reminderDueAt(NOW, { at }), String(at)).toBeUndefined();
    }
  });
});

describe("remind_me", () => {
  afterEach(() => vi.useRealTimers());

  test("starts a run for this speaker, under the session's key so cancel can find it", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    const workflows = installStubWorkflows({ runId: "wrun_1" });
    const ctx = createToolContext({ clientId: "kitchen", workflows });
    const result = await runTool(remindMe, { text: "call the plumber", at: "17:00" }, ctx);
    expect(result).toEqual({ scheduled: true, text: "call the plumber", due: "5 PM" });
    expect(workflows.start).toHaveBeenCalledWith(
      remind,
      { clientId: "kitchen", text: "call the plumber", dueAt: new Date(2026, 8, 28, 17).getTime() },
      {
        label: "call the plumber · Mon, Sep 28 at 5 PM",
        meta: { text: "call the plumber", when: "Mon, Sep 28 at 5 PM" },
      },
    );
  });

  test("a session with no client id (a browser tab) cannot take one", async () => {
    const workflows = installStubWorkflows();
    const ctx = createToolContext({ workflows });
    const result = await runTool(remindMe, { text: "x", in_seconds: 60 }, ctx);
    expect(result).toHaveProperty("error");
    expect(workflows.start).not.toHaveBeenCalled();
  });

  test("no usable time, or more than a week away, is refused", async () => {
    const workflows = installStubWorkflows();
    const ctx = createToolContext({ clientId: "k", workflows });
    expect(await runTool(remindMe, { text: "x", at: "five" }, ctx)).toHaveProperty("error");
    const tooFar = MAX_REMINDER_MS / 1000 + 1;
    expect(await runTool(remindMe, { text: "x", in_seconds: tooFar }, ctx)).toHaveProperty("error");
    expect(workflows.start).not.toHaveBeenCalled();
  });
});

describe("reminder labels", () => {
  test("say when in words that don't go stale, as the label and the meta", () => {
    const at5 = new Date(2026, 8, 28, 17).getTime();
    expect(reminderRun("call the plumber", at5)).toEqual({
      label: "call the plumber · Mon, Sep 28 at 5 PM",
      meta: { text: "call the plumber", when: "Mon, Sep 28 at 5 PM" },
    });
    expect(reminderRun("meds", at5, undefined, "every weekday").label).toBe(
      "meds · every weekday at 5 PM",
    );
  });

  test("a reminder is matched by the words that name it", () => {
    const pending = [
      { id: "a", text: "call the plumber", when: "Mon, Sep 28 at 5 PM" },
      { id: "b", text: "take my meds", when: "every weekday at 8 AM" },
      { id: "c", text: "your timer", when: "Mon, Sep 28 at 2:10 PM" },
    ];
    const ids = (which: string) => matchReminders(pending, which).map((r) => r.id);
    expect(ids("never mind the plumber reminder")).toEqual(["a"]);
    expect(ids("my meds one")).toEqual(["b"]);
    expect(ids("cancel my timer")).toEqual(["c"]);
    expect(ids("the 5 PM one")).toEqual(["a"]);
    expect(ids("the dentist")).toEqual([]);
    expect(ids("my reminder")).toEqual([]);
  });
});

/** A reminder run as remind_me starts it: its label, and the meta read back. */
const run = (
  runId: string,
  label: string,
  status: "running" | "pending" | "completed" = "running",
) => {
  const [text = "", when = ""] = label.split(" · ");
  const base = { runId, workflow: "remind", key: "session", label, meta: { text, when } };
  return status === "completed"
    ? createRunSnapshot({ ...base, status, output: {} })
    : createRunSnapshot({ ...base, status });
};

describe("list_reminders", () => {
  test("lists this speaker's reminders that haven't gone off, with when", async () => {
    const workflows = createRecordingWorkflows({
      workflows: { remind },
      runs: [
        run("a", "call the plumber · Mon, Sep 28 at 5 PM"),
        run("b", "take my meds · every weekday at 8 AM", "pending"),
        run("c", "flip the laundry · Mon, Sep 28 at 1 PM", "completed"),
      ],
    });
    const ctx = createToolContext({ clientId: "kitchen", workflows });
    expect(await runTool(listReminders, {}, ctx)).toEqual({
      reminders: [
        { text: "call the plumber", when: "Mon, Sep 28 at 5 PM" },
        { text: "take my meds", when: "every weekday at 8 AM" },
      ],
    });
  });
});

test("a reminder set before runs carried meta lists by its whole label", async () => {
  const workflows = createRecordingWorkflows({
    workflows: { remind },
    runs: [
      createRunSnapshot({
        runId: "old",
        workflow: "remind",
        key: "session",
        label: "take my meds · every weekday at 8 AM",
        status: "pending",
      }),
      createRunSnapshot({ runId: "bare", workflow: "remind", key: "session", status: "pending" }),
    ],
  });
  const ctx = createToolContext({ clientId: "kitchen", workflows });
  expect(await runTool(listReminders, {}, ctx)).toEqual({
    reminders: [
      { text: "take my meds · every weekday at 8 AM", when: "" },
      { text: "", when: "" },
    ],
  });
});

describe("cancel_reminders", () => {
  const world = () =>
    createRecordingWorkflows({
      workflows: { remind },
      runs: [
        run("a", "call the plumber · Mon, Sep 28 at 5 PM"),
        run("b", "take my meds · every weekday at 8 AM", "pending"),
        run("c", "take my vitamins · every day at 9 PM"),
      ],
    });

  test("'never mind the plumber reminder' cancels only that one", async () => {
    const workflows = world();
    const ctx = createToolContext({ clientId: "kitchen", workflows });
    expect(await runTool(cancelReminders, { which: "the plumber reminder" }, ctx)).toEqual({
      cancelled: 1,
      reminders: [{ text: "call the plumber", when: "Mon, Sep 28 at 5 PM" }],
    });
    expect(workflows.cancelled).toEqual(["a"]);
  });

  test("several matches cancel nothing and come back to ask which, unless all", async () => {
    const workflows = world();
    const ctx = createToolContext({ clientId: "kitchen", workflows });
    const out = await runTool(cancelReminders, { which: "take my" }, ctx);
    expect(out).toMatchObject({
      cancelled: 0,
      several_match: [{ text: "take my meds" }, { text: "take my vitamins" }],
    });
    expect(workflows.cancelled).toEqual([]);
    expect(await runTool(cancelReminders, { which: "take my", all: true }, ctx)).toMatchObject({
      cancelled: 2,
    });
    expect(workflows.cancelled).toEqual(["b", "c"]);
  });

  test("no match cancels nothing and lists what there is", async () => {
    const workflows = world();
    const ctx = createToolContext({ clientId: "kitchen", workflows });
    const out = await runTool(cancelReminders, { which: "dentist" }, ctx);
    expect(String((out as { error?: unknown }).error)).toContain("call the plumber");
    expect(workflows.cancelled).toEqual([]);
  });

  test("all alone cancels every one not yet gone off, and neither is refused", async () => {
    const workflows = installStubWorkflows({
      // The agent names the def: the stub matches `remind` to the runs of "remind" by it.
      agent: { workflows: { remind } },
      runs: [
        createRunSnapshot({ runId: "a", workflow: "remind", status: "running" }),
        createRunSnapshot({ runId: "b", workflow: "remind", status: "pending" }),
        createRunSnapshot({ runId: "c", workflow: "remind", status: "completed", output: {} }),
      ],
    });
    const ctx = createToolContext({ clientId: "kitchen", workflows });
    expect(await runTool(cancelReminders, { all: true }, ctx)).toEqual({ cancelled: 2 });
    expect(workflows.cancelAll).toHaveBeenCalledWith(remind, "session");
    expect(await runTool(cancelReminders, {}, ctx)).toHaveProperty("error");
  });
});

describe("the remind workflow", () => {
  test("sleeps until it is due, then queues it in one step", async () => {
    const dueAt = NOW.getTime() + 60_000;
    const ctx = createWorkflowContext({ runSteps: false });
    await remindFlow({ clientId: "kitchen", text: "flip the laundry", dueAt }, ctx);
    expect(ctx.slept).toEqual([{ label: "due", until: new Date(dueAt) }]);
    expect(ctx.steps.map((s) => s.name)).toEqual(["deliver"]);
  });

  test("deliver queues the reminder for the agent under the run's step id, and speaks nothing", async () => {
    const { inbox, speech, notices } = installNoticeWorld();
    const ctx = createWorkflowContext({ runId: "wrun_7" });
    await remindFlow({ clientId: "kitchen", text: "flip the laundry", dueAt: 0 }, ctx);
    expect(notices()).toMatchObject([
      {
        client_id: "kitchen",
        id: "wrun_7:deliver#0",
        event: "reminder",
        text: "Reminder: flip the laundry",
        data: { text: "flip the laundry" },
      },
    ]);
    expect(speech.calls).toEqual([]);
    // The page is woken, with no audio: the live agent words it.
    expect(inbox.calls).toMatchObject([
      {
        clientId: "kitchen",
        notice: { id: "wrun_7:deliver#0", event: "notice", data: { event: "reminder" } },
      },
    ]);
    expect(inbox.calls[0]?.notice.audio).toBeUndefined();
  });

  test("a page that is busy or gone still leaves the reminder queued, and the run completes", async () => {
    const { db } = installNoticeWorld();
    installStubClientInbox({ answer: "busy" });
    const ctx = createWorkflowContext({ runId: "wrun_8" });
    await expect(remindFlow({ clientId: "kitchen", text: "x", dueAt: 0 }, ctx)).resolves.toEqual({
      delivered: true,
    });
    expect(noticesOf(db)).toMatchObject([{ id: "wrun_8:deliver#0", text: "Reminder: x" }]);
  });
});
