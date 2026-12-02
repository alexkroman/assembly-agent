import { tool, toolFailure } from "@alexkroman1/aai";
import { z } from "zod";
import { isWaiting, markAsked } from "../call.ts";
import { rest } from "../supabase.ts";

// "They can do 7:30 instead: is that OK?" When the other person asks for something the
// task doesn't cover, ask the person we're calling for, live: the question goes to the
// call's row (add_call_question), the assistant's call run tells them within seconds,
// and their answer comes back on this call as "Quick update from …" (agent.ts).

export default tool({
  description:
    "Ask the person you're calling for a question you can't answer from the task (a " +
    "different time, a price, a choice between options), while the call goes on. Then " +
    "tell the other person you're checking, e.g. 'One moment, let me check with them', " +
    "and keep the conversation going politely; their answer arrives as a 'Quick update " +
    "from' line. If none comes within about a minute, say you'll confirm and call back.",
  inputSchema: z.object({
    question: z
      .string()
      .trim()
      .min(5)
      .max(300)
      .describe("One short question, e.g. 'They can't do 7. Is 7:30 OK?'"),
  }),
  async execute({ question }, ctx) {
    // One open question at a time: the answer to the last one is still on its way.
    if (isWaiting(ctx.sessionId)) {
      return toolFailure(
        "Not asked: your last question is still waiting for its answer, which arrives as a " +
          "'Quick update from' line. Don't ask again. Keep them company; if it takes more " +
          "than about a minute, say you'll call back, then report_outcome and hang_up.",
      );
    }
    const count = await rest<number | null>(ctx, "/rpc/add_call_question", {
      method: "POST",
      body: { p_session_id: ctx.sessionId, p_text: question },
    });
    if (!count) return toolFailure("Can't reach them right now: say you'll check and call back.");
    markAsked(ctx.sessionId, question);
    return { asked: question };
  },
});
