import { tool } from "@alexkroman1/aai";
import { z } from "zod";
import { MAX_EMAIL_CHARS } from "../src/messaging/email.ts";
import { emailResult } from "../src/shared.ts";

// "Email me that." To the address saved on the page, from their own Gmail (email.ts).
// Where text_me can't go: links, and anything too long for a text. Sent by a run
// (workflows/email.ts), because Gmail through Composio is too slow to hold the turn for;
// they hear about it only if it didn't go (a notice, notices.ts).
export default tool({
  description:
    "Email something to their own saved address (the email they signed in with, never " +
    "chosen here): a note they dictate ('email me a note that…'), search results with " +
    "links, a recipe, directions, a list, anything too long to say or with links a text " +
    "can't carry. Use this, not app_task, for anything you can write yourself. Then just " +
    "say it's on its way; you'll tell them if it couldn't be sent.",
  inputSchema: z.object({
    subject: z.string().trim().min(1).max(150).describe("A short subject line"),
    body: z
      .string()
      .trim()
      .min(1)
      .max(MAX_EMAIL_CHARS)
      .describe("The full version, written to be read: plain text, links as full URLs"),
  }),
  requiresClient: "Email only works when you're signed in.",
  async execute({ subject, body }, ctx, { clientId }) {
    // Keyed by the user, so their runs can be listed (GET /api/tasks).
    await ctx.workflows.start(
      emailResult,
      { clientId, subject, body },
      { key: clientId, label: `Email: ${subject}` },
    );
    return { sending: true };
  },
});
