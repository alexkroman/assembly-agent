import { tool, toolFailure } from "@alexkroman1/aai";
import { z } from "zod";
import { approveCall } from "../src/calls/calls.ts";
import { call } from "../src/shared.ts";

// Step two: dial a call prepare_call drafted, after they said yes to its read-back. The
// server checks the draft is this session's, still fresh and under the day's cap, so a
// call can't be placed from a draft nobody here heard.
export default tool({
  description:
    "Place a call prepared with prepare_call, ONLY after they clearly said yes to its " +
    "read-back. Afterwards say you're calling now and will tell them how it went.",
  inputSchema: z.object({
    call_id: z.string().max(64).describe("The call_id prepare_call returned"),
  }),
  requiresClient: "Calls can only be placed from a speaker or the page.",
  async execute({ call_id }, ctx, { clientId }) {
    const approved = await approveCall(ctx, call_id, { sessionId: ctx.sessionId, clientId });
    if (approved.status === "refused") return toolFailure(approved.why);
    await ctx.workflows.start(
      call,
      { callId: call_id, clientId },
      { key: clientId, label: `Call ${approved.call.callee}: ${approved.call.goal}` },
    );
    return { calling: approved.call.callee };
  },
});
