import { installStubClientInbox, installStubSpeech } from "@alexkroman1/aai/testing/vitest";
import { type FakeSupabase, installFakeSupabase, stubSupabaseEnv } from "./test-supabase.ts";

// What a run queues for the live agent (notices.ts): rows in the fake Supabase's
// `notices` table, plus the wake-up each one sends the page on its inbox. A run never
// speaks, so the speech stub is installed only to show nothing is synthesized.

/** The `notices` rows queued in `db`, in the order they were queued. */
export function noticesOf(db: FakeSupabase): Record<string, unknown>[] {
  return db.tables.notices ?? [];
}

/** A fake Supabase (with its env), an inbox that records wake-ups, and a speech stub. */
export function installNoticeWorld(seed: Parameters<typeof installFakeSupabase>[0] = {}) {
  stubSupabaseEnv();
  const db = installFakeSupabase(seed);
  const inbox = installStubClientInbox();
  const speech = installStubSpeech();
  return { db, inbox, speech, notices: () => noticesOf(db) };
}
