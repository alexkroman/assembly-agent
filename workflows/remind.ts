import type { WorkflowContext } from "@alexkroman1/aai";
import { addDays, type WallClock, wallClock, zonedInstant } from "../local-time.ts";

// A reminder (tools/remind_me.ts): sleep until it is due, then say it on their page. A
// RECURRING one ("every weekday at 8") is the same run looping: say it, work out the next
// occurrence in THEIR time zone (local-time.ts), sleep, again. Each occurrence's sleep and
// delivery are their own journaled steps, so a restart resumes at the right one.
// cancel_reminders cancels the run, which stops every occurrence still to come.

export type Repeat = "daily" | "weekdays" | "weekly";

export type RemindInput = {
  clientId: string;
  text: string;
  /** The first (or only) time it is due, epoch ms. */
  dueAt: number;
  /** Repeat at the same wall-clock time: every day, Monday to Friday, or every week. */
  repeat?: Repeat | undefined;
  /** Their zone, so "8 AM" stays 8 AM across daylight saving. */
  tz?: string | undefined;
};

/** A recurring reminder says itself at most this many times (a year of dailies). */
export const MAX_OCCURRENCES = 366;

export async function remindFlow(input: RemindInput, ctx: WorkflowContext) {
  let due = input.dueAt;
  const total = input.repeat ? MAX_OCCURRENCES : 1;
  for (let i = 0; i < total; i++) {
    // Occurrence 0 keeps the step names a one-off has always used.
    const n = i === 0 ? "" : `-${i}`;
    await ctx.sleep(`due${n}`, new Date(due));
    await ctx.sayOnClient(`deliver${n}`, input.clientId, {
      event: "reminder",
      text: `Reminder: ${input.text}`,
      data: { text: input.text },
    });
    if (!input.repeat) break;
    due = nextOccurrence(due, input.repeat, input.tz);
  }
  return { delivered: true };
}

export const WEEKDAYS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
] as const;
export type Weekday = (typeof WEEKDAYS)[number];

/**
 * The first time a repeating reminder is due: `due` (the next `at`, today or tomorrow),
 * moved to a weekday for "weekdays", or to `on` for "weekly".
 */
export function firstOccurrence(due: number, repeat: Repeat, tz?: string, on?: Weekday): number {
  const at = wallClock(new Date(due), tz);
  let day = at;
  if (repeat === "weekdays") {
    while (weekday(day) === 0 || weekday(day) === 6) day = addDays(day, 1);
  } else if (repeat === "weekly" && on) {
    while (weekday(day) !== WEEKDAYS.indexOf(on)) day = addDays(day, 1);
  }
  return zonedInstant({ ...day, hour: at.hour, minute: at.minute }, tz);
}

const weekday = (w: WallClock) => new Date(Date.UTC(w.year, w.month - 1, w.day)).getUTCDay();

/** The occurrence after `after` (an instant it fired at), same wall-clock time, in `tz`. */
export function nextOccurrence(after: number, repeat: Repeat, tz?: string): number {
  const was = wallClock(new Date(after), tz);
  let day = addDays(was, repeat === "weekly" ? 7 : 1);
  if (repeat === "weekdays") {
    while (weekday(day) === 0 || weekday(day) === 6) day = addDays(day, 1);
  }
  return zonedInstant({ ...day, hour: was.hour, minute: was.minute }, tz);
}
