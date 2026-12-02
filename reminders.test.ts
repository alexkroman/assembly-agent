import { DEFAULT_CLIENT_DELIVERY_ATTEMPTS } from "@alexkroman1/aai/step";
import {
  createRecordingWorkflows,
  createRunSnapshot,
  createToolContext,
  createWorkflowContext,
  runTool,
} from "@alexkroman1/aai/testing";
import {
  installStubClientInbox,
  installStubSpeech,
  installStubWorkflows,
} from "@alexkroman1/aai/testing/vitest";
import { afterEach, describe, expect, test, vi } from "vitest";
import { matchReminders, parseLabel, reminderLabel } from "./reminder-runs.ts";
import { MAX_REMINDER_MS, remind, reminderDueAt, spokenDue } from "./shared.ts";
import cancelReminders from "./tools/cancel_reminders.ts";
import listReminders from "./tools/list_reminders.ts";
import remindMe from "./tools/remind_me.ts";
import { remindFlow } from "./workflows/remind.ts";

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

describe("spokenDue", () => {
  test("under an hour it says how long, not a clock time", () => {
    expect(spokenDue(NOW, NOW.getTime() + 60_000)).toBe("in a minute");
    expect(spokenDue(NOW, NOW.getTime() + 20 * 60_000)).toBe("in 20 minutes");
  });

  test("says today's time bare, and names tomorrow or the weekday", () => {
    expect(spokenDue(NOW, new Date(2026, 8, 28, 17, 0).getTime())).toBe("5 PM");
    expect(spokenDue(NOW, new Date(2026, 8, 28, 17, 30).getTime())).toBe("5:30 PM");
    expect(spokenDue(NOW, new Date(2026, 8, 29, 7, 0).getTime())).toBe("tomorrow at 7 AM");
    expect(spokenDue(NOW, new Date(2026, 8, 30, 7, 5).getTime())).toBe("Wednesday at 7:05 AM");
    expect(spokenDue(NOW, new Date(2026, 9, 4, 9, 0).getTime())).toBe("Sunday at 9 AM");
  });

  test("a week out is today's weekday again, so it says the date too", () => {
    // NOW is a Monday: next Monday morning is under 7 days away but still a Monday.
    expect(spokenDue(NOW, new Date(2026, 9, 5, 9, 0).getTime())).toBe("Monday, October 5 at 9 AM");
    expect(spokenDue(NOW, new Date(2026, 9, 5, 14, 0).getTime())).toBe("Monday, October 5 at 2 PM");
  });

  test("midnight and noon", () => {
    expect(spokenDue(NOW, new Date(2026, 8, 29, 0, 0).getTime())).toBe("tomorrow at 12 AM");
    expect(spokenDue(NOW, new Date(2026, 8, 29, 12, 0).getTime())).toBe("tomorrow at 12 PM");
  });
});

describe("remind_me", () => {
  afterEach(() => vi.useRealTimers());

  test("starts a run for this speaker, keyed by its client id so cancel can find it", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    const workflows = installStubWorkflows({ runId: "wrun_1" });
    const ctx = createToolContext({ clientId: "kitchen", workflows });
    const result = await runTool(remindMe, { text: "call the plumber", at: "17:00" }, ctx);
    expect(result).toEqual({ scheduled: true, text: "call the plumber", due: "5 PM" });
    expect(workflows.start).toHaveBeenCalledWith(
      remind,
      { clientId: "kitchen", text: "call the plumber", dueAt: new Date(2026, 8, 28, 17).getTime() },
      { key: "kitchen", label: "call the plumber · Mon, Sep 28 at 5 PM" },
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
  test("say when in words that don't go stale, and read back", () => {
    const at5 = new Date(2026, 8, 28, 17).getTime();
    expect(reminderLabel("call the plumber", at5)).toBe("call the plumber · Mon, Sep 28 at 5 PM");
    expect(reminderLabel("meds", at5, undefined, "every weekday")).toBe(
      "meds · every weekday at 5 PM",
    );
    expect(parseLabel("call the plumber · Mon, Sep 28 at 5 PM")).toEqual({
      text: "call the plumber",
      when: "Mon, Sep 28 at 5 PM",
    });
    expect(parseLabel("written elsewhere")).toEqual({ text: "written elsewhere", when: "" });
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

const run = (
  runId: string,
  label: string,
  status: "running" | "pending" | "completed" = "running",
) =>
  status === "completed"
    ? createRunSnapshot({ runId, workflow: "remind", key: "kitchen", label, status, output: {} })
    : createRunSnapshot({ runId, workflow: "remind", key: "kitchen", label, status });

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
      runs: [
        createRunSnapshot({ runId: "a", workflow: "remind", status: "running" }),
        createRunSnapshot({ runId: "b", workflow: "remind", status: "pending" }),
        createRunSnapshot({ runId: "c", workflow: "remind", status: "completed", output: {} }),
      ],
    });
    const ctx = createToolContext({ clientId: "kitchen", workflows });
    expect(await runTool(cancelReminders, { all: true }, ctx)).toEqual({ cancelled: 2 });
    expect(workflows.cancelAll).toHaveBeenCalledWith(remind, "kitchen");
    expect(await runTool(cancelReminders, {}, ctx)).toHaveProperty("error");
  });
});

describe("the remind workflow", () => {
  test("sleeps until it is due, then delivers in one retried step", async () => {
    const dueAt = NOW.getTime() + 60_000;
    const ctx = createWorkflowContext({ runSteps: false });
    await remindFlow({ clientId: "kitchen", text: "flip the laundry", dueAt }, ctx);
    expect(ctx.slept).toEqual([{ label: "due", until: new Date(dueAt) }]);
    expect(ctx.steps).toEqual([{ name: "deliver", maxAttempts: DEFAULT_CLIENT_DELIVERY_ATTEMPTS }]);
  });

  test("deliver says the reminder on the speaker under the run id", async () => {
    const speech = installStubSpeech({ pcmBytes: 3200 });
    const inbox = installStubClientInbox();
    const ctx = createWorkflowContext({ runId: "wrun_7" });
    await remindFlow({ clientId: "kitchen", text: "flip the laundry", dueAt: 0 }, ctx);
    expect(speech.calls).toMatchObject([{ text: "Reminder: flip the laundry" }]);
    expect(inbox.calls).toHaveLength(1);
    const [{ clientId, notice }] = inbox.calls as [(typeof inbox.calls)[number]];
    expect(clientId).toBe("kitchen");
    expect(notice).toMatchObject({
      id: "wrun_7",
      event: "reminder",
      // `said` is what the page shows as the speaker's turn: the words it spoke.
      data: { text: "flip the laundry", said: "Reminder: flip the laundry" },
    });
    expect(notice.audio?.length).toBe(3200);
  });

  test("a speaker that is busy fails the attempt as retryable, so the step redelivers", async () => {
    installStubSpeech();
    installStubClientInbox({ answer: "busy" });
    const ctx = createWorkflowContext({ runId: "wrun_8" });
    await expect(
      remindFlow({ clientId: "kitchen", text: "x", dueAt: 0 }, ctx),
    ).rejects.toMatchObject({ name: "ClientUnreachableError", reason: "busy" });
  });
});
