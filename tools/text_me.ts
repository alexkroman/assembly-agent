import { tool, toolFailure } from "@alexkroman1/aai";
import { TEXTBELT_MAX_MESSAGE_CHARS } from "@alexkroman1/aai/channels";
import { errorMessage, isToolFailure } from "@alexkroman1/aai/utils";
import { z } from "zod";
import {
  missingField,
  type Owned,
  readProfile,
  sendText,
  sessionOwner,
  spokenPhone,
  writeProfile,
} from "../profile.ts";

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
    "that address', 'send that to my phone'). Write it to be read: complete, plain, no " +
    "markdown. Links are taken out, so name the site instead of a URL.",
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
    try {
      await sendText(me, profile.phone, message);
    } catch (err) {
      return toolFailure(`The text didn't go: ${errorMessage(err)}`);
    }
    await countText(me, today, sent + 1);
    return { sent: true, to: spokenPhone(profile.phone) };
  },
});

async function countText(me: Owned, day: string, n: number): Promise<void> {
  // Best-effort: a text that went out is not undone by a lost count.
  await writeProfile(me, { [COUNT_KEY]: `${day}:${n}` } as Parameters<
    typeof writeProfile
  >[1]).catch(() => {});
}
