import type { RouteContext } from "@alexkroman1/aai";
import {
  createRecordingSpeech,
  createRouteContext,
  createTranscriptSession,
} from "@alexkroman1/aai/testing";
import { afterEach, expect, test, vi } from "vitest";
import { callRoute } from "#test/helpers/routes.ts";
import { installFakeSupabase, SUPABASE_ENV } from "#test/helpers/supabase.ts";

// What background runs queued (notices.ts), handed to the user's LIVE agent to tell in its
// own words: only into one of their own sessions, only while it is live, and each notice
// once.

/** POST /announce from `clientId`, as the server hands it over. */
const announce = (clientId: string, sessionId: string, ctx: RouteContext) =>
  callRoute("POST /announce", { clientId, body: { sessionId } }, ctx);

const queued = (id: string, client_id = "u_me") => ({
  client_id,
  id,
  event: "reminder",
  text: `Reminder: ${id}`,
  created_at: new Date().toISOString(),
  expires_at: null,
  told_at: null,
});

function context(live: boolean, takes = true) {
  const speech = createRecordingSpeech();
  const ctx = createRouteContext({
    env: SUPABASE_ENV,
    clientTranscript: async (clientId) => ({
      sessions: clientId === "u_me" ? [createTranscriptSession({ sessionId: "s-mine" })] : [],
      supported: true,
    }),
    speech: (sessionId) =>
      live && sessionId === "s-mine"
        ? { ...speech, announce: (i: string) => takes && speech.announce(i) }
        : undefined,
  });
  return { ctx, speech };
}

afterEach(() => vi.useRealTimers());

test("hands what's queued to the user's own live agent, once, and nothing is said verbatim", async () => {
  const db = installFakeSupabase({ notices: [queued("flip the laundry"), queued("x", "u_other")] });
  const { ctx, speech } = context(true);
  expect(await announce("u_me", "s-mine", ctx)).toEqual({ told: 1 });
  expect(speech.announced).toHaveLength(1);
  expect(speech.announced[0]).toContain("Reminder: flip the laundry");
  expect(speech.announced[0]).not.toContain("Reminder: x");
  expect(speech.said).toEqual([]);
  expect(db.tables.notices?.find((r) => r.client_id === "u_other")?.told_at).toBeNull();
  // Asked again (a second tab, a wake racing the orb start): nothing left to tell.
  expect(await announce("u_me", "s-mine", ctx)).toEqual({ told: 0 });
  expect(speech.announced).toHaveLength(1);
});

test("nothing queued: the agent isn't asked", async () => {
  installFakeSupabase();
  const { ctx, speech } = context(true);
  expect(await announce("u_me", "s-mine", ctx)).toEqual({ told: 0 });
  expect(speech.announced).toEqual([]);
});

test("never into someone else's session", async () => {
  const db = installFakeSupabase({ notices: [queued("a")] });
  const { ctx, speech } = context(true);
  expect(await announce("u_other", "s-mine", ctx)).toEqual({ told: 0 });
  expect(speech.announced).toEqual([]);
  expect(db.requests()).toEqual([]);
});

test("a session that is no longer live tells nothing, and leaves the notices queued", async () => {
  const db = installFakeSupabase({ notices: [queued("a")] });
  const { ctx } = context(false);
  expect(await announce("u_me", "s-mine", ctx)).toEqual({ told: 0 });
  expect(db.tables.notices?.[0]?.told_at).toBeNull();
});

test("an agent that can't take them gives them back, untold, for next time", async () => {
  const db = installFakeSupabase({ notices: [queued("a")] });
  const { ctx } = context(true, false);
  expect(await announce("u_me", "s-mine", ctx)).toEqual({ told: 0 });
  expect(db.tables.notices?.[0]?.told_at).toBeNull();
});
