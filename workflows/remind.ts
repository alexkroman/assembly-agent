import { addDays, type WorkflowContext } from "@alexkroman1/aai";
import { civilDateIn, clockTimeIn, zonedInstant } from "@alexkroman1/aai/experimental";

// A reminder (tools/remind_me.ts): sleep until it is due, then say it on their page. A
// RECURRING one ("every weekday at 8") is the same run looping: say it, work out the next
// occurrence in THEIR time zone, sleep, again. Each occurrence's sleep and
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
    // One name per kind of step: the journal tells repeats apart by occurrence.
    await ctx.sleep("due", new Date(due));
    await ctx.sayOnClient("deliver", input.clientId, {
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
  let day = civilDateIn(due, tz);
  if (repeat === "weekdays") day = nextWeekday(day);
  else if (repeat === "weekly" && on) {
    while (weekday(day) !== WEEKDAYS.indexOf(on)) day = addDays(day, 1);
  }
  return zonedInstant(day, clockTimeIn(due, tz), tz);
}

/** 0 (Sunday) to 6 for a `YYYY-MM-DD`. */
const weekday = (iso: string) => new Date(`${iso}T00:00:00Z`).getUTCDay();

/** `iso`, or the Monday after it when it falls on a weekend. */
function nextWeekday(iso: string): string {
  let day = iso;
  while (weekday(day) === 0 || weekday(day) === 6) day = addDays(day, 1);
  return day;
}

/** The occurrence after `after` (an instant it fired at), same wall-clock time, in `tz`. */
export function nextOccurrence(after: number, repeat: Repeat, tz?: string): number {
  const day = addDays(civilDateIn(after, tz), repeat === "weekly" ? 7 : 1);
  return zonedInstant(repeat === "weekdays" ? nextWeekday(day) : day, clockTimeIn(after, tz), tz);
}
