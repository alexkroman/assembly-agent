import type { WorkflowContext } from "@alexkroman1/aai";
import { nextOccurrence, type Repeat, type Weekday } from "@alexkroman1/aai/experimental";
import { tell } from "../src/messaging/notices.ts";

// A reminder (tools/remind_me.ts): sleep until it is due, then queue it for the live agent
// to say (notices.ts). A RECURRING one ("every weekday at 8") is the same run looping: queue it, work out the next
// occurrence in THEIR time zone, sleep, again. Each occurrence's sleep and
// delivery are their own journaled steps, so a restart resumes at the right one.
// cancel_reminders cancels the run, which stops every occurrence still to come.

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
    await tell(ctx, "deliver", input.clientId, {
      event: "reminder",
      text: `Reminder: ${input.text}`,
      data: { text: input.text },
    });
    if (input.repeat) due = nextOccurrence(due, input.repeat, input.tz);
  }
  return { delivered: true };
}

/** The days a weekly reminder can repeat on: the tool's enum (tools/remind_me.ts). */
export const WEEKDAYS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
] as const satisfies readonly Weekday[];
