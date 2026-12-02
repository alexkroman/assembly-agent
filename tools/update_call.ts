import { tool, toolFailure } from "@alexkroman1/aai";
import { isToolFailure } from "@alexkroman1/aai/utils";
import { z } from "zod";
import { sessionOwner } from "../profile.ts";
import { rest } from "../supabase.ts";

// "Tell them four works for me." While a call they approved is still going, pass the
// calling agent a new instruction (supabase/migrations: add_call_update). It relays it on
// the call at the next pause (caller/agent.ts). Only their own newest live call.

export default tool({
  description:
    "While a phone call you placed for them is still going, pass the caller a new " +
    "instruction or answer from them, e.g. 'tell them four o'clock works' or 'ask if they " +
    "have parking'. It is relayed on the call at the next pause. Not for starting a call.",
  inputSchema: z.object({
    update: z
      .string()
      .trim()
      .min(2)
      .max(300)
      .describe("What to tell the person on the call, in plain words"),
  }),
  async execute({ update }, ctx) {
    const me = sessionOwner(ctx);
    if (isToolFailure(me)) return me;
    const callId = await rest<string | null>(me, "/rpc/add_call_update", {
      method: "POST",
      body: { p_client_id: me.clientId, p_text: update },
    });
    if (!callId) return toolFailure("There's no call in progress to update.");
    return { passed_on: update };
  },
});
