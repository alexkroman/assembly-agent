import { requireSessionClient, tool, toolFailure } from "@alexkroman1/aai";
import { isToolFailure } from "@alexkroman1/aai/utils";
import { z } from "zod";
import { draftCall } from "../calls.ts";
import { normalizePhone, owned, readProfile, spokenPhone } from "../profile.ts";

/** A call that schedules something puts at most this many times on the table. */
export const MAX_OFFERED_TIMES = 3;

const spokenList = (items: readonly string[]) =>
  items.length > 1
    ? `${items.slice(0, -1).join(", ")} or ${items.slice(-1).join("")}`
    : items.join("");

// "Call Luigi's and book a table for four at seven." Step one of two: write down exactly
// what the calling agent will do, for them to hear and approve. Nothing is dialled here;
// place_call does that, and only for a draft they said yes to.
export default tool({
  description:
    "Prepare a phone call the assistant will make for them to a business or person, when " +
    "they ask you to call someone (book, order, ask, reschedule). Gather the number and " +
    "what they want first. This does NOT dial: read back what it returns and ask them to " +
    "confirm; only after a clear yes, call place_call with the call_id.",
  inputSchema: z.object({
    callee: z.string().min(1).max(120).describe('Who is being called, e.g. "Luigi\'s Pizza"'),
    phone: z
      .string()
      .max(40)
      .describe("Their number as said or found, with area code; +country code outside the US"),
    goal: z
      .string()
      .min(3)
      .max(1000)
      .describe(
        "What the call is for, with every detail they gave, e.g. a table for 4 at 7 PM tonight",
      ),
    may_agree: z
      .string()
      .max(500)
      .optional()
      .describe("What the assistant may accept without checking back, e.g. any time 6:30-7:30"),
    must_not: z
      .string()
      .max(500)
      .optional()
      .describe("Anything they said not to do or share, beyond the usual rules"),
    offer_times: z
      .array(z.string().trim().min(1).max(80))
      .max(MAX_OFFERED_TIMES)
      .optional()
      .describe(
        "ONLY when they asked for the call to schedule something (an appointment, a " +
          `booking, a meeting): the times that work for them, at most ${MAX_OFFERED_TIMES}, ` +
          'best first, e.g. ["7 PM"] or ["Thursday 3 PM", "Friday 10 AM"]. Use the times they ' +
          "gave; one is enough, so don't hold the call up to ask for more. " +
          "Leave it out for any other call: then no times are offered.",
      ),
  }),
  async execute({ callee, phone, goal, may_agree, must_not, offer_times }, ctx) {
    const clientId = requireSessionClient(
      ctx,
      "Calls can only be placed from a speaker or the page.",
    );
    if (isToolFailure(clientId)) return clientId;
    const to = normalizePhone(phone);
    if (!to)
      return toolFailure("That isn't a phone number I can call. Ask for it with the area code.");
    const owner =
      (await readProfile(owned(ctx, clientId)).catch(() => ({ name: undefined }))).name ?? "";
    // The times travel inside may_agree (the brief the calling agent reads), capped by the
    // schema above, so the call can never put more than three on the table.
    const times = offer_times ?? [];
    const offer = times.length
      ? `Offer only these times, one at a time, in this order: ${times.join("; ")}. ` +
        "Propose no other time; if none works, say you'll check with them and call back"
      : "";
    const agree = [may_agree, offer].filter(Boolean).join(". ");
    const id = await draftCall(ctx, {
      client_id: clientId,
      session_id: ctx.sessionId,
      to_number: to,
      callee,
      goal,
      may_agree: agree,
      must_not: must_not ?? "",
      owner_name: owner,
    });
    return {
      call_id: id,
      read_back:
        `I'll call ${callee} at ${spokenPhone(to)}, say I'm an AI assistant calling for ` +
        `${owner || "you"}, and ${goal}.` +
        (may_agree ? ` I may agree to: ${may_agree}.` : "") +
        (times.length ? ` I'll offer only these times: ${spokenList(times)}.` : "") +
        " I won't give any payment or ID details, and I'll hang up within five minutes.",
      next:
        "Say read_back to them exactly as written: don't paraphrase, shorten it, or drop the " +
        "AI-assistant sentence. Then ask if you should place the call. Call place_call only " +
        "after a clear yes.",
    };
  },
});
