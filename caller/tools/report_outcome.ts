import { tool, toolFailure } from "@alexkroman1/aai";
import { z } from "zod";
import { finishCall, markReported, refusedThisTurn } from "../call.ts";

// What the person we called for is told when the call is over: the assistant's call run
// (../../workflows/call.ts) reads calls.outcome back and says it on their speaker, and
// call_status shows it. Called once the goal is settled, or can't be, just before hang_up.
export default tool({
  description:
    "Record how the call went, for the person you're calling for, before you end the " +
    "call. Only once it's over: they've confirmed the result in their own words, or it " +
    "clearly can't happen. Never in a reply that answers a question they just asked you (a " +
    "name, a time): they're still talking, so answer and wait. The outcome: one or two " +
    "sentences with every concrete detail (times, names, prices, confirmation numbers), or " +
    "what went wrong and what they'd need to do.",
  inputSchema: z.object({
    outcome: z
      .string()
      .trim()
      .min(3)
      .max(600)
      .describe("e.g. 'Booked a table for 4 at 7:15 tonight under Sam; they hold it 15 minutes.'"),
  }),
  async execute({ outcome }, ctx) {
    // Just told the call is still on (a refused hang_up): not this turn.
    if (refusedThisTurn(ctx.sessionId, ctx.turn)) {
      return toolFailure(
        "Not now: you were just told the call is still on. Answer them and keep going; " +
          "report on a later turn, once it is settled or clearly can't be.",
      );
    }
    await finishCall(ctx, ctx.sessionId, { outcome });
    markReported(ctx.sessionId);
    return { recorded: true };
  },
});
