import { clockTime, requireSessionClient, tool } from "@alexkroman1/aai";
import { firstOccurrence, spokenWhen } from "@alexkroman1/aai/experimental";
import { isToolFailure } from "@alexkroman1/aai/utils";
import { z } from "zod";
import { owned, readProfile } from "../profile.ts";
import { reminderLabel } from "../reminder-runs.ts";
import { MAX_REMINDER_MS, remind, reminderDueAt } from "../shared.ts";
import { WEEKDAYS } from "../workflows/remind.ts";

// "Remind me to call the plumber at five." Held by the AGENT, not the speaker, so it outlives
// the session and a reboot: a durable run sleeps until it is due, speaks the reminder, and pushes the audio to
// the speaker's inbox socket (workflows/remind.ts). The speaker is found by the ?client= id
// it opened this session with, which is also the id its inbox socket is held under.

export default tool({
  description:
    "Set a reminder said out loud later, e.g. 'remind me to call the plumber at five' or " +
    "'in twenty minutes, remind me to flip the laundry', or a repeating one, 'every weekday " +
    "at 8 remind me to take my meds' (at plus repeat). Give exactly one of in_seconds or at. Also for a plain countdown ('set a timer for ten minutes'): " +
    "then the text is what it was for, or 'your timer'.",
  inputSchema: z.object({
    text: z
      .string()
      .min(1)
      .max(120)
      .describe("What to remind them of, as a short phrase, e.g. 'call the plumber'"),
    in_seconds: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe("How long from now, in seconds, when they said a duration"),
    // clockTime states the zero-padding in its description, the half a model gets wrong
    // ("4:45" for quarter to five), and refuses an unpadded time before execute runs.
    at: clockTime("the time of day they said (five pm is 17:00)").optional(),
    repeat: z
      .enum(["daily", "weekdays", "weekly"])
      .optional()
      .describe(
        "Only for a repeating reminder, with at: 'every day at 8' is daily, 'every weekday' " +
          "or 'Monday to Friday' is weekdays, 'every Monday' is weekly with weekday monday",
      ),
    weekday: z.enum(WEEKDAYS).optional().describe("The day a weekly reminder repeats on"),
  }),
  async execute({ text, in_seconds, at, repeat, weekday }, ctx) {
    const clientId = requireSessionClient(ctx, "This device can't receive reminders.");
    if (isToolFailure(clientId)) return clientId;
    const now = new Date();
    // "At five" is five where THEY are; no zone saved, the server's.
    const tz = (await readProfile(owned(ctx, clientId)).catch(() => undefined))?.timezone;
    const next = reminderDueAt(now, { inSeconds: in_seconds, at }, tz);
    const dueAt = next !== undefined && repeat ? firstOccurrence(next, repeat, tz, weekday) : next;
    if (dueAt === undefined) return { error: "Say when: a time of day or how long from now." };
    if (repeat && !at) return { error: "A repeating reminder needs a time of day, like 8 AM." };
    if (!repeat && dueAt - now.getTime() > MAX_REMINDER_MS) {
      return { error: "Reminders can be at most a week away." };
    }
    const due = spokenWhen(now, dueAt, tz);
    const every = repeat
      ? repeat === "weekly" && weekday
        ? `every ${weekday[0]?.toUpperCase()}${weekday.slice(1)}`
        : { daily: "every day", weekdays: "every weekday", weekly: "every week" }[repeat]
      : undefined;
    // The label is what list_reminders and GET /api/tasks read back (reminder-runs.ts).
    await ctx.workflows.start(
      remind,
      { clientId, text, dueAt, ...(repeat ? { repeat, ...(tz ? { tz } : {}) } : {}) },
      { key: clientId, label: reminderLabel(text, dueAt, tz, every) },
    );
    if (every) return { scheduled: true, text, repeats: `${every}, starting ${due}` };
    return { scheduled: true, text, due };
  },
});
