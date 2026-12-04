import {
  codeMatches,
  hashCode,
  mintDigitCode,
  requireSessionClient,
  type ToolContext,
} from "@alexkroman1/aai";
import { sendToChannel, textbeltChannel } from "@alexkroman1/aai/channels";
import type { EnvContext } from "@alexkroman1/aai/step";
import type { ToolFailure } from "@alexkroman1/aai/utils";
import { normalizePhone as toE164 } from "@alexkroman1/aai/utils";
import { smsBody } from "./messaging/sms.ts";
import { forUser, type Owned, owned, run } from "./supabase.ts";

// Re-exported: profile.ts is where most callers already get them.
export { type Owned, owned } from "./supabase.ts";

// Each user's profile: the few exact facts tools act on, kept in the `profile` table
// (supabase/migrations), one set of rows per signed-in user (`client_id`, their id).
// Every function here takes an {@link Owned} context naming whose profile it is, so a
// read or write can't reach another user's rows. Nothing is configured in code or
// .env: a tool that needs a
// field that is not saved yet fails with an instruction to ask for it
// (`missingField`), the model asks, and `update_profile` saves the answer.
//
// A phone number is never saved as said. It is texted a code first and becomes
// `phone` only when that code is read back (tools/confirm_phone.ts), so nobody can point
// the agent's texts at a stranger's number.

/** What a tool that needs a signed-in user says without one (`tool({ requiresClient })`). */
export const SIGNED_IN = "This only works when you're signed in.";

/**
 * The signed-in user of a tool's session, or the failure to return. Every session is
 * one user's (server.mjs signs each connect in), so this only fails for a test or probe.
 */
export function sessionOwner(ctx: ToolContext): Owned | ToolFailure {
  const clientId = requireSessionClient(ctx, SIGNED_IN);
  return typeof clientId === "string" ? owned(ctx, clientId) : clientId;
}

/** The fields a person can set, and what each is for (shown to the model). */
export const PROFILE_FIELDS = {
  name: "What to call them",
  home_address: "Their street address, for weather, pollen and places near home",
  phone: "Their mobile number, where texts and research reports go",
} as const;
export type ProfileField = keyof typeof PROFILE_FIELDS;

export type Profile = Partial<Record<ProfileField, string>> & {
  /** "lat,lng" of home_address, saved with it so a lookup near home costs no geocode. */
  home_coords?: string;
  /**
   * Where email_me sends (email.ts). Set on the page only, never by voice: an address
   * spelled aloud is easily misheard, and one anyone in the room could change would let
   * them redirect what the speaker emails.
   */
  email?: string;
  /** Their IANA zone, as their browser last reported it (?tz=, saved by context.ts). */
  timezone?: string;
};

/** An email address as the page saves it, or undefined when it can't be one. */
export function normalizeEmail(typed: string): string | undefined {
  const email = typed.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254 ? email : undefined;
}

/** The whole profile, fresh from the database. */
export async function readProfile(ctx: Owned): Promise<Profile> {
  const rows = await run<{ key: string; value: string }[]>(
    forUser(ctx, "profile").select("key,value"),
  );
  return Object.fromEntries(rows.map((r) => [r.key, r.value])) as Profile;
}

/** Save fields, or delete the ones given as null. */
export async function writeProfile(
  ctx: Owned,
  fields: Partial<Record<keyof Profile, string | null>>,
): Promise<void> {
  const entries = Object.entries(fields);
  const set = entries
    .filter((e): e is [string, string] => typeof e[1] === "string")
    .map(([key, value]) => ({ key, value, updated_at: new Date().toISOString() }));
  const cleared = entries.filter(([, v]) => v === null).map(([k]) => k);
  if (set.length) {
    await run(forUser(ctx, "profile").upsert(set, { onConflict: "client_id,key" }));
  }
  if (cleared.length) {
    await run(forUser(ctx, "profile").delete().in("key", cleared));
  }
}

/** The failure a tool returns when a field it needs is not saved: it tells the model to ask. */
export function missingField(field: ProfileField, forWhat: string): string {
  const how =
    field === "phone"
      ? "Ask for their mobile number, then call update_profile with it; they will get a code to read back."
      : `Ask for it, then call update_profile with field "${field}" and try again.`;
  return `I don't have their ${field.replace("_", " ")} yet, which I need ${forWhat}. ${how}`;
}

/** The profile as the system prompt states it. */
export function describeProfile(profile: Profile): string {
  const lines = [
    profile.name && `Their name is ${profile.name}.`,
    profile.home_address && `Their home address is ${profile.home_address}.`,
    profile.phone && `Texts go to their number ending in ${profile.phone.slice(-4)}.`,
    profile.email && "They have an email address saved, so email_me can email them.",
  ].filter(Boolean);
  return lines.length ? `What you know about them: ${lines.join(" ")}` : "";
}

// --- Phone numbers ---------------------------------------------------------

/**
 * E.164, or undefined when it can't be one. A number said without a country code is
 * taken as US/Canada (+1), the one assumption here: say the country code for anywhere else.
 */
export function normalizePhone(said: string): string | undefined {
  return toE164(said, { defaultCountry: "US" });
}

/** How a number is said back: only its last four digits. */
export function spokenPhone(phone: string): string {
  return `the number ending in ${phone.slice(-4).split("").join(" ")}`;
}

/** Codes texted per user per day, across all numbers: each one costs a text. */
export const MAX_CODES_PER_DAY = 5;
export const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;

/** Text via Textbelt; throws with Textbelt's own reason, which the model can say. */
export async function sendText(ctx: EnvContext, phone: string, message: string): Promise<void> {
  const key = ctx.env.TEXTBELT_KEY;
  if (!key) throw new Error("Texting is not set up: TEXTBELT_KEY is missing from agent/.env");
  // Plain punctuation and a length its encoding is accepted at (sms.ts).
  await sendToChannel(textbeltChannel({ key, to: phone, links: "strip" }), {
    text: smsBody(message),
  });
}

export type StartResult =
  | { status: "sent"; phone: string }
  | { status: "unchanged" }
  | { status: "invalid" }
  | { status: "rate_limited" };

/** Text a code to `said`, to be read back to `confirmPhone`. */
export async function startPhoneVerification(ctx: Owned, said: string): Promise<StartResult> {
  const phone = normalizePhone(said);
  if (!phone) return { status: "invalid" };
  if ((await readProfile(ctx)).phone === phone) return { status: "unchanged" };

  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const recent = await run<{ id: number }[]>(
    forUser(ctx, "phone_verification").select("id").gte("created_at", since),
  );
  if (recent.length >= MAX_CODES_PER_DAY) return { status: "rate_limited" };

  const code = mintDigitCode(6);
  const [row] = await run<{ id: number }[]>(
    forUser(ctx, "phone_verification")
      .insert({
        phone,
        code_sha256: await hashCode(code),
        expires_at: new Date(Date.now() + CODE_TTL_MS).toISOString(),
      })
      .select("id"),
  );
  try {
    await sendText(
      ctx,
      phone,
      `Your assistant code is ${code}. Say it to the assistant to confirm this number.`,
    );
  } catch (err) {
    // No text went out, so no code can be read back: don't let the row count
    // against the day's limit either.
    if (row) await run(forUser(ctx, "phone_verification").delete().eq("id", row.id));
    throw err;
  }
  return { status: "sent", phone };
}

export type ConfirmResult =
  | { status: "confirmed"; phone: string }
  | { status: "wrong"; attemptsLeft: number }
  | { status: "none_pending" };

/** Check a code read back against the newest pending one; a match saves the number. */
export async function confirmPhone(ctx: Owned, code: string): Promise<ConfirmResult> {
  const [pending] = await run<
    { id: number; phone: string; code_sha256: string; attempts: number }[]
  >(
    forUser(ctx, "phone_verification")
      .select("id,phone,code_sha256,attempts")
      .gt("expires_at", new Date().toISOString())
      .lt("attempts", MAX_ATTEMPTS)
      .order("created_at", { ascending: false })
      .limit(1),
  );
  if (!pending) return { status: "none_pending" };

  if (!(await codeMatches(code, pending.code_sha256))) {
    const attempts = pending.attempts + 1;
    await run(forUser(ctx, "phone_verification").update({ attempts }).eq("id", pending.id));
    return { status: "wrong", attemptsLeft: MAX_ATTEMPTS - attempts };
  }
  await writeProfile(ctx, { phone: pending.phone });
  // Spent: expire it rather than delete it, so it still counts against the day's limit.
  await run(
    forUser(ctx, "phone_verification")
      .update({ expires_at: new Date().toISOString() })
      .eq("id", pending.id),
  );
  return { status: "confirmed", phone: pending.phone };
}
