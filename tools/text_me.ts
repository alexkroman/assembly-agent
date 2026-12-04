import { tool, toolFailure } from "@alexkroman1/aai";
import { TEXTBELT_MAX_MESSAGE_CHARS } from "@alexkroman1/aai/channels";
import { errorMessage, isToolFailure } from "@alexkroman1/aai/utils";
import { z } from "zod";
import {
  missingField,
  readProfile,
  sendText,
  sessionOwner,
  spokenPhone,
  writeProfile,
} from "../src/profile.ts";

// "Text me that address." The SDK's text_me builtin can only text the server owner's
// number or one the browser claims, and every signed-in user shares this server, so this
// is its multi-tenant twin: it texts ONE number, the signed-in user's own, saved in their
// profile only after they read back a code texted to it (update_profile, confirm_phone).

/** Texts per user per day: everyone shares the server's Textbelt key. */
export const MAX_TEXTS_PER_DAY = 10;
/** Where the day's count is kept: a profile row, `YYYY-MM-DD:n`. */
const COUNT_KEY = "texts_today";

export default tool({
  description:
    "Text them something right now, to their own verified phone, when they ask ('text me " +
    "that address', 'send that to my phone'). Write it to be READ, not heard: complete, " +
    "plain, numbers as digits (43.2, $18, 7:30 PM), no markdown. Links are taken out, so " +
    "name the site instead of a URL.",
  inputSchema: z.object({
    message: z
      .string()
      .trim()
      .min(1)
      .max(TEXTBELT_MAX_MESSAGE_CHARS)
      .describe("The whole text, written for reading"),
  }),
  async execute({ message }, ctx) {
    const me = sessionOwner(ctx);
    if (isToolFailure(me)) return me;
    const profile = await readProfile(me);
    if (!profile.phone) return toolFailure(missingField("phone", "to text them"));
    if (!ctx.env.TEXTBELT_KEY) return toolFailure("Texting isn't set up on this server.");

    const today = new Date().toISOString().slice(0, 10);
    const [day, count] = (profile[COUNT_KEY as keyof typeof profile] ?? "").split(":");
    const sent = day === today ? Number(count) || 0 : 0;
    if (sent >= MAX_TEXTS_PER_DAY) {
      return toolFailure(
        `That's ${MAX_TEXTS_PER_DAY} texts today, the daily limit. Offer to email it.`,
      );
    }
    // Reserve the slot BEFORE sending, and send nothing if it can't be saved: the cap
    // fails closed. (Two texts racing in the same instant could both pass the check;
    // a session's tool calls run one at a time, so that takes two sessions at once.)
    try {
      await writeProfile(me, { [COUNT_KEY]: `${today}:${sent + 1}` } as CountField);
    } catch {
      return toolFailure("Texting is unavailable right now. Offer to email it.");
    }
    try {
      await sendText(me, profile.phone, message);
    } catch (err) {
      return toolFailure(`The text didn't go: ${errorMessage(err)}`);
    }
    return { sent: true, to: spokenPhone(profile.phone) };
  },
});

/** The day's count, as the profile row writeProfile takes. */
type CountField = Parameters<typeof writeProfile>[1];
