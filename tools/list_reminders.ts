import { tool } from "@alexkroman1/aai";
import { pendingReminders } from "#src/reminders/reminder-runs.ts";

// "What reminders do I have?" Every reminder set from this speaker is a run under the
// session's key (agent.ts `workflowKey`: their client id); the ones not yet gone off are what's listed, oldest first.

export default tool({
  description:
    "List their reminders and timers that haven't gone off yet, each with what it's for " +
    "and when: for 'what reminders do I have?' or 'when's my timer?'. Say them briefly.",
  async execute(_args, ctx) {
    const reminders = await pendingReminders(ctx.workflows);
    return { reminders: reminders.map(({ text, when }) => ({ text, when })) };
  },
});
