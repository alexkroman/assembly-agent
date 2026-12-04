import { sessionClientId, tool, toolFailure } from "@alexkroman1/aai";
import { z } from "zod";
import { research } from "../src/shared.ts";

// "Do some deep research on heat pumps for an old house." Minutes of work, so it can't
// happen in this conversation: this starts a durable run (workflows/research.ts) and
// answers now. The run queues a summary for you to tell them when it is done
// (notices.ts), and texts the report to their own verified phone only
// when they asked for a text: nothing is texted unasked.
export default tool({
  description:
    "Start a deep research job that takes a few minutes: several searches and pages " +
    "read, then a written report. Use it when they ask you to research, look into, " +
    "dig into, or compare something in depth, not for a quick fact you can search " +
    "now. You tell them the results when it's done. Set text only when they asked " +
    "for the report to be texted.",
  inputSchema: z.object({
    topic: z
      .string()
      .min(3)
      .max(1000)
      .describe(
        "What to research, with every detail they gave, e.g. 'heat pumps for a 1920s house in Portland'",
      ),
    text: z
      .boolean()
      .optional()
      .describe("True only if they asked to be texted the report; else it is only said"),
  }),
  async execute({ topic, text = false }, ctx) {
    const clientId = sessionClientId(ctx);
    // A session with no user has nobody to tell it to, and a text they didn't ask for is
    // the one thing this must not do: ask instead.
    if (!(clientId || text)) {
      return toolFailure(
        "There's nobody signed in to tell the results to. Ask whether to text them the report.",
      );
    }
    // Keyed by the user, so their runs can be listed (GET /api/tasks).
    await ctx.workflows.start(
      research,
      { topic, clientId, text },
      clientId ? { key: clientId, label: topic } : { label: topic },
    );
    return {
      started: true,
      // What the model can promise: it can only tell a signed-in user.
      delivery: !clientId
        ? "texted"
        : text
          ? "you tell them when it's done (if their orb is off by then, the next time they turn it on), and it's texted"
          : "you tell them when it's done (if their orb is off by then, the next time they turn it on)",
    };
  },
});
