import { tool } from "@alexkroman1/aai";
import { z } from "zod";
import { appJob } from "../src/shared.ts";

// EVERYTHING on the user's apps goes through here: "what's on my calendar", "email Sam
// I'm running late", "summarize my last 50 emails", "tell me when Sam emails". A Composio
// action is round trips too slow to hold the turn for, so this starts a durable run
// (workflows/app-job.ts) and answers now; the run queues the answer for the agent to
// tell them when it is done (notices.ts), the way a reminder comes due. It is texted too only when they asked for a text.

// What the agent says as it hands off is the SDK's TOOLS rule for a tool that starts work
// and answers later: one short line fitted to what they asked ("Checking your calendar.",
// "Sending that to Sam."), never a scripted "On it". `delivery` tells it where the answer
// will land.

export default tool({
  description:
    "Do anything in their own apps (email, calendar, Slack, documents, tasks, notes and " +
    "more; never your own memory or past conversations with them, which is " +
    "read_memory_file): look something up, summarize, send, create, update, or watch for " +
    "something ('tell me when Sam emails'). It runs in the background and the answer is " +
    "said when it's done, usually within a minute; nothing can check on it before then, " +
    "so never call it again for a task already running. Without confirmed it can only read.",
  inputSchema: z.object({
    task: z
      .string()
      .trim()
      .min(3)
      .max(500)
      .describe(
        "The whole task with every detail they gave, e.g. 'list my calendar events for " +
          "today' or 'email sam@example.com that I'm 10 minutes late'",
      ),
    confirmed: z
      .boolean()
      .optional()
      .describe(
        "true ONLY when they said yes to exactly this send, post, booking, purchase, " +
          "deletion or change. Without it the job can only read.",
      ),
    watch: z
      .boolean()
      .optional()
      .describe(
        "true when they asked to be told when something happens ('tell me when Sam emails')",
      ),
    email_answer: z
      .boolean()
      .optional()
      .describe("true when they asked for this task's answer by email ('email me the summary')"),
    text: z
      .boolean()
      .optional()
      .describe(
        "REQUIRED true whenever they said 'text me' or asked for the answer by text: the " +
          "task wording alone does not send a text. Never for 'email me' (that is email_answer)" +
          " or 'slack me' (a send to confirm). Else leave it out; the answer is said.",
      ),
  }),
  requiresClient: "Apps only work when you're signed in.",
  async execute(
    { task, text = false, confirmed = false, watch = false, email_answer = false },
    ctx,
    { clientId },
  ) {
    // Keyed by the user, so their runs can be listed (GET /api/tasks).
    await ctx.workflows.start(
      appJob,
      { task, clientId, text, confirmed, watch, emailMe: email_answer },
      { key: clientId, label: task },
    );
    return {
      started: true,
      delivery: text
        ? "you tell them when it's done (if their orb is off by then, the next time they turn it on), and it's texted"
        : "you tell them when it's done (if their orb is off by then, the next time they turn it on); nothing is texted",
    };
  },
});
