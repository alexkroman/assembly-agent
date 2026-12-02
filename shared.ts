import { isClockTime, spokenDate, spokenTime, workflow } from "@alexkroman1/aai";
import { z } from "zod";
import { addDays, clockIn, dayIn, wallClock, zonedInstant } from "./local-time.ts";
import { alertFlow } from "./workflows/alert.ts";
import { appEventFlow } from "./workflows/app-event.ts";
import { appJobFailure, appJobFlow } from "./workflows/app-job.ts";
import { callFlow } from "./workflows/call.ts";
import { emailFlow } from "./workflows/email.ts";
import { memorizeFlow } from "./workflows/memorize.ts";
import { remindFlow } from "./workflows/remind.ts";
import { researchWorkflow } from "./workflows/research.ts";

// The workflows' declarations, in a module both agent.ts and the tools import:
// ctx.workflows.start(remind, …) takes the definition, and a tool cannot import agent.ts
// (the bundle is agent.ts plus every tools/ file, so that import closes a cycle).

export const remind = workflow({
  description: "Say a reminder when it is due, once or on a repeating schedule",
  input: z.object({
    clientId: z.string().describe("Whose reminder (their client id)"),
    text: z.string().describe("What to remind them of"),
    dueAt: z.number().describe("When it is first due, as epoch milliseconds"),
    repeat: z.enum(["daily", "weekdays", "weekly"]).optional().describe("Repeat schedule"),
    tz: z.string().optional().describe("Their time zone, for the repeat's wall-clock time"),
  }),
  run: remindFlow,
});

export const alert = workflow({
  description: "Check a condition they asked about each day, and tell them only when it holds",
  input: z.object({
    clientId: z.string().describe("Whose alert (their client id)"),
    condition: z.string().describe("What to check, in their words"),
    firstCheckAt: z.number().describe("The first check, epoch ms"),
    days: z.number().int().describe("How many daily checks"),
    location: z.string().optional().describe("Where weather or 'near me' is checked"),
    tz: z.string().optional().describe("Their time zone"),
  }),
  run: alertFlow,
});

/** deepResearchWorkflow's definition, declared with its input and failure handling. */
export const research = researchWorkflow;

export const call = workflow({
  description: "Dial a call the user approved, wait for it to end, and say how it went",
  input: z.object({
    callId: z.string().describe("The approved calls row (tools/place_call.ts)"),
    clientId: z.string().describe("The speaker that asked, told the outcome"),
  }),
  run: callFlow,
});

export const appEvent = workflow({
  description: "Judge an event from a watched app and say it on the speaker if it was wanted",
  input: z.object({
    clientId: z.string().describe("The speaker that asked to be told (its ?client= id)"),
    instruction: z.string().describe("What they asked to be told about, in their words"),
    app: z.string().describe("The app it came from, e.g. gmail"),
    trigger: z.string().describe("The Composio trigger that fired"),
    event: z.string().describe("The event, compacted (composioTriggerText)"),
  }),
  run: appEventFlow,
});

export const appJob = workflow({
  description: "Do a task on the user's apps, say the answer, and text or email it if asked",
  input: z.object({
    task: z.string().describe("The task, with every detail they gave"),
    clientId: z.string().describe("The speaker it runs for: its apps, and where it's said"),
    text: z.boolean().optional().describe("Whether they asked for the answer by text"),
    confirmed: z
      .boolean()
      .optional()
      .describe("They said yes to this exact change (a send to someone, a post, a booking…)"),
    watch: z.boolean().optional().describe("They asked to be told when something happens"),
    emailMe: z.boolean().optional().describe("Email the answer to their saved address when done"),
  }),
  run: appJobFlow,
  // Said on the speaker when the run fails for good, or a failed job is silence.
  onFailure: appJobFailure,
});

export const emailResult = workflow({
  description: "Email something to the user's saved address, from their own Gmail",
  input: z.object({
    clientId: z.string().describe("The speaker whose connected Gmail sends it"),
    subject: z.string().describe("The subject line"),
    body: z.string().describe("The email, written to be read"),
  }),
  run: emailFlow,
});

export const memorize = workflow({
  description: "After a conversation (the dream): today's note, and MEMORY.md",
  input: z.object({
    clientId: z.string().describe("The speaker the conversation was on (its ?client= id)"),
    sessionId: z.string().describe("The session that ended"),
    throughEvent: z.number().describe("Its last event index: how far the dream has written"),
  }),
  run: memorizeFlow,
});

/** Longest a reminder may wait: the run parks that long, and past a week it is a calendar. */
export const MAX_REMINDER_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * When a reminder is due: `inSeconds` from now, or the next `at` ("17:30", 24-hour,
 * zero-padded: the tool's `clockTime` field) in this machine's time zone — the agent runs
 * on a computer in the home, so its clock is the speaker's. The model does not know the
 * time, so it passes what they SAID and this does the arithmetic. Undefined when neither
 * (or an `at` isClockTime refuses, like "9:30" or "24:00") was given.
 */
export function reminderDueAt(
  now: Date,
  when: { inSeconds?: number | undefined; at?: string | undefined },
  tz?: string,
): number | undefined {
  if (when.inSeconds !== undefined) return now.getTime() + when.inSeconds * 1000;
  if (when.at === undefined || !isClockTime(when.at)) return undefined;
  const [h, m] = when.at.split(":").map(Number);
  // The time of day they said, on THEIR calendar (local-time.ts): today, or tomorrow
  // when it has already passed there.
  const today = { ...wallClock(now, tz), hour: h ?? 0, minute: m ?? 0 };
  const due = zonedInstant(today, tz);
  return due > now.getTime() ? due : zonedInstant(addDays(today, 1), tz);
}

/**
 * "5:30 PM", "tomorrow at 7 AM", "Wednesday at 7 AM" — what the agent says back, in THEIR
 * timezone. The SDK's spokenTime drops ":00" on the hour, which a TTS engine would read as
 * "zero zero". The weekday alone names a day this week; a week out (the MAX_REMINDER_MS
 * edge) is today's weekday again, so that one gets spokenDate's month and day too:
 * "Monday, October 5 at 2 PM".
 */
export function spokenDue(now: Date, dueAt: number, tz?: string): string {
  // Under an hour, a clock time misleads ("1 PM" for a minute from 12:59): say how long.
  const minutes = Math.ceil((dueAt - now.getTime()) / 60_000);
  if (minutes < 60) return minutes <= 1 ? "in a minute" : `in ${minutes} minutes`;
  const due = new Date(dueAt);
  const time = spokenTime(clockIn(due, tz));
  const day = dayIn(due, tz);
  const here = wallClock(now, tz);
  const on = (days: number) => {
    const w = addDays(here, days);
    return `${w.year}-${String(w.month).padStart(2, "0")}-${String(w.day).padStart(2, "0")}`;
  };
  if (day === on(0)) return time;
  if (day === on(1)) return `tomorrow at ${time}`;
  // spokenDate is "Monday, June 8": its weekday is everything before the comma.
  const date = spokenDate(day);
  // YYYY-MM-DD compares as a string, and by DAY: next Monday at 9 is under seven days from
  // Monday at 2 but is still a Monday.
  return `${day < on(7) ? date.split(",")[0] : date} at ${time}`;
}
