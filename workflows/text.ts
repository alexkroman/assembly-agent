import type { StepOptions } from "@alexkroman1/aai";
import { stepEnvContext } from "@alexkroman1/aai/step";
import { errorMessage } from "@alexkroman1/aai/utils";
import { owned, readProfile, sendText } from "../src/profile.ts";

// A run's result by text, for the runs that text it only when asked (research.ts,
// app-job.ts). The assistant still says the answer either way.
//
// Texts go to ONE number: the user's own, saved in their profile only after they read
// back a code texted to it (profile.ts). Never a number the browser claims and never the
// server owner's: every signed-in user shares this server's Textbelt key.

/** A retried text is a second text: few attempts, unlike the announcement's. */
export const TEXT_STEP = { maxAttempts: 3 } satisfies StepOptions;

/**
 * How the result went by text. Not sent is not a failed run: the answer is written and
 * the assistant still says it, with the reason the text didn't go.
 */
export type Texted = { sent: true } | { sent: false; why?: string };

/** Text `report` to `clientId`'s verified phone. Links are stripped (Textbelt's rule). */
export async function textOwner(clientId: string, report: string): Promise<Texted> {
  const env = stepEnvContext();
  const { phone } = await readProfile(owned(env, clientId));
  if (!phone) return { sent: false, why: "you haven't saved a phone number yet." };
  if (!env.env.TEXTBELT_KEY) return { sent: false, why: "texting isn't set up on this server." };
  try {
    await sendText(env, phone, report);
    return { sent: true };
  } catch (err) {
    return { sent: false, why: errorMessage(err) };
  }
}
