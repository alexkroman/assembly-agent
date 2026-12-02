import { mine, type Owned } from "./profile.ts";
import { rest } from "./supabase.ts";

// The lines of each conversation, copied by the after-conversation run
// (workflows/memorize.ts) into `conversation_turns` and searched by search_memory, the way
// Hermes's session_search reads its message log: a daily note summarizes a conversation in
// ~120 words, and the detail asked about later ("the name of that place") is in the lines.

/** One committed line, as the memorize run read it. */
export type Line = { role: "user" | "assistant"; content: string; at: number };

/** A line longer than this is kept cut: it is searched, not read back whole. */
export const MAX_LINE_CHARS = 2000;

/**
 * Six or more digits in a run, spaces, dashes or dots allowed between: a code read back
 * (the phone check's six digits), a card, account or phone number. Never kept: a time,
 * a year or a price is shorter.
 */
const SECRET_DIGITS = /\d(?:[ .-]?\d){5,}/g;

/** A line as it is kept: digit runs that could be a code or a number blanked out. */
export function redact(text: string): string {
  return text.replace(SECRET_DIGITS, "[number]");
}

/** Save a conversation's lines under its day's note; a retry's repeats are no-ops. */
export async function saveLines(
  ctx: Owned,
  row: { sessionId: string; day: string; lines: readonly Line[] },
): Promise<void> {
  const body = row.lines
    .filter((l) => l.content.trim())
    .map((l) => ({
      client_id: ctx.clientId,
      session_id: row.sessionId,
      at: new Date(l.at).toISOString(),
      role: l.role,
      text: redact(l.content.trim()).slice(0, MAX_LINE_CHARS),
      day: row.day,
    }));
  if (!body.length) return;
  await rest(ctx, "/conversation_turns?on_conflict=client_id,session_id,at,role", {
    method: "POST",
    prefer: "resolution=ignore-duplicates,return=minimal",
    body,
  });
}

export type SaidHit = {
  session_id: string;
  day: string;
  at: string;
  role: string;
  text: string;
  /** The line just before it in the same conversation, when there is one. */
  before_role: string | null;
  before: string | null;
};

/** The best-matching lines of THIS user's conversations (supabase search_turns). */
export async function searchLines(ctx: Owned, query: string, limit = 5): Promise<SaidHit[]> {
  return await rest<SaidHit[]>(ctx, "/rpc/search_turns", {
    method: "POST",
    body: { p_client_id: ctx.clientId, p_query: query, p_limit: limit },
  });
}

/** Forget a day's lines, with its note (routes.ts DELETE /memory/file). */
export async function deleteDayLines(ctx: Owned, day: string): Promise<void> {
  await rest(ctx, `/conversation_turns?${mine(ctx)}&day=eq.${encodeURIComponent(day)}`, {
    method: "DELETE",
  });
}
