import { sessionClientId, tool } from "@alexkroman1/aai";
import { toolFailure } from "@alexkroman1/aai/utils";
import { z } from "zod";
import { matchReminders, pendingReminders } from "../src/reminders/reminder-runs.ts";
import { remind } from "../src/shared.ts";

// Every reminder set from this speaker is a run keyed by its client id. "Never mind the
// plumber reminder" cancels the run whose label names the plumber, and only that one;
// "cancel my reminders" (all: true) cancels every run under the key not yet gone off.
// Several matches cancel nothing: the model is handed them to ask which.

export default tool({
  description:
    "Cancel a reminder or timer that hasn't gone off yet. For one ('never mind the plumber " +
    "reminder', 'cancel my timer'), pass which with the words that name it. Set all to " +
    "true only when they asked to cancel all of them ('cancel all my reminders'); with " +
    "which too, it cancels every one that matches.",
  inputSchema: z.object({
    which: z
      .string()
      .trim()
      .max(120)
      .optional()
      .describe("Words naming the reminder, e.g. 'plumber' or 'the 5 PM one'"),
    all: z.boolean().optional().describe("true only when they asked to cancel all of them"),
  }),
  async execute({ which, all }, ctx) {
    const clientId = sessionClientId(ctx);
    if (!clientId) return { cancelled: 0 };
    if (all && !which) return { cancelled: await ctx.workflows.cancelAll(remind, clientId) };
    if (!which) return toolFailure("Say which reminder, or set all for every one.");
    const pending = await pendingReminders(ctx.workflows, clientId);
    if (!pending.length) return { cancelled: 0, note: "They have no reminders pending." };
    const matched = matchReminders(pending, which);
    const list = (rs: typeof pending) => rs.map(({ text, when }) => ({ text, when }));
    if (!matched.length) {
      return toolFailure(
        `No reminder matches "${which}"; nothing was cancelled. Their reminders: ` +
          JSON.stringify(list(pending)),
      );
    }
    if (matched.length > 1 && !all) {
      return {
        cancelled: 0,
        several_match: list(matched),
        note: "Nothing was cancelled. Ask which one, then call again naming it (or with all).",
      };
    }
    const ended = await Promise.all(matched.map((r) => ctx.workflows.cancel(r.id)));
    const done = matched.filter((_, i) => ended[i]);
    return { cancelled: done.length, reminders: list(done) };
  },
});
