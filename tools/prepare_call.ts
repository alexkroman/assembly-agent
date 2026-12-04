import { tool, toolFailure } from "@alexkroman1/aai";
import { z } from "zod";
import { draftCall } from "#src/calls/calls.ts";
import { normalizePhone, owned, readProfile, spokenPhone } from "#src/profile.ts";

/** A call that schedules something puts at most this many times on the table. */
export const MAX_OFFERED_TIMES = 3;

const spokenList = (items: readonly string[]) =>
  items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} or ${items.at(-1)}`;

// The read-back is said WORD FOR WORD, so it must read right whatever the model passed.
// Production (2026-12-02) said "I'll call Alex at the number ending in 7-2-9-1 at the number
// ending in 7 2 9 1, … and Call Alex and find a time….": the callee carried the number, the
// goal was a capitalized command repeating the call, and two periods met.

/** Without end punctuation, so the template's own period is the only one. */
const bare = (text: string) => text.trim().replace(/[.!?;:,\s]+$/, "");

/** Who, without the number the template already says: "Alex at the number ending in…" → "Alex". */
export function calleeName(callee: string): string {
  const name = bare(
    callee
      .replace(/\s+(at|on)\s+(the\s+)?(number|phone|cell)\b.*$/i, "")
      .replace(/\s+(at|on)\s+\+?[\d(][\d\s().-]{6,}.*$/i, ""),
  );
  return name || bare(callee);
}

/** Verbs a goal opens with, lowered to follow "and": "and book a table…". */
const GOAL_VERBS =
  /^(say|ask|book|schedule|reschedule|order|cancel|confirm|check|find|tell|make|get|request|let|leave|see|set|move|change|arrange|reserve|inquire|wish|thank|pick|place)\b/i;

/** The goal as it follows "…calling for you, and": no repeat of the call, no capital, no period. */
export function goalClause(goal: string, callee: string): string {
  const name = calleeName(callee).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const g = bare(goal).replace(
    new RegExp(`^(call|phone|ring)\\s+(${name}|them|him|her)\\s+(and|to)\\s+`, "i"),
    "",
  );
  if (GOAL_VERBS.test(g)) return g.charAt(0).toLowerCase() + g.slice(1);
  // A request rather than a command ("a table for 4 at 7"): what the call asks about.
  return `ask about ${/^(A|An|The|My|Our|Their|Some)\b/.test(g) ? g.charAt(0).toLowerCase() + g.slice(1) : g}`;
}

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
    callee: z
      .string()
      .max(120)
      .optional()
      .describe(
        'Who is being called, e.g. "Luigi\'s Pizza". Leave it out when they gave only a ' +
          "number: never ask who it is just to fill this in.",
      ),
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
  requiresClient: "Calls can only be placed from a speaker or the page.",
  async execute({ callee = "", phone, goal, may_agree, must_not, offer_times }, ctx, { clientId }) {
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
      // A number with no name ("call 503 555 0188 and say hi") is still a call: the record
      // names it by its number. Gemma filled the field with "Unknown", which the SDK refuses.
      callee: calleeName(callee) || spokenPhone(to),
      goal,
      may_agree: agree,
      must_not: must_not ?? "",
      owner_name: owner,
    });
    return {
      call_id: id,
      read_back:
        `I'll call ${calleeName(callee) ? `${calleeName(callee)} at ` : ""}${spokenPhone(to)}, ` +
        "say I'm an AI assistant " +
        `calling for ${owner || "you"}, and ${goalClause(goal, callee)}.` +
        (may_agree ? ` I may agree to: ${bare(may_agree)}.` : "") +
        (times.length ? ` I'll offer only these times: ${spokenList(times)}.` : "") +
        " I won't give any payment or ID details, and I'll hang up within five minutes.",
      next:
        "Say read_back to them exactly as written: don't paraphrase, shorten it, or drop the " +
        "AI-assistant sentence, and ask nothing before it: it already holds what they asked " +
        "for. Then ask if you should place the call. Call place_call only after a clear yes.",
    };
  },
});
