import type { RouteContext } from "@alexkroman1/aai";
import {
  createRecordingSpeech,
  createRouteContext,
  createTranscriptSession,
} from "@alexkroman1/aai/testing";
import { expect, test } from "vitest";
import { callRoute } from "./test-routes.ts";

// A finished job's answer, said inside the user's LIVE conversation: only into one of
// their own sessions, and only while it is live.

/** POST /say from `clientId`, as the server hands it over. */
const say = (clientId: string, body: unknown, ctx: RouteContext) =>
  callRoute("POST /say", { clientId, body }, ctx);

function context(live: boolean) {
  const speech = createRecordingSpeech();
  const ctx = createRouteContext({
    clientTranscript: async (clientId) => ({
      sessions: clientId === "u_me" ? [createTranscriptSession({ sessionId: "s-mine" })] : [],
    }),
    speech: (sessionId) => (live && sessionId === "s-mine" ? speech : undefined),
  });
  const spoken = () => speech.said.map((line) => line.text);
  return { ctx, spoken };
}

test("says the answer in the user's own live session", async () => {
  const { ctx, spoken } = context(true);
  const out = await say("u_me", { sessionId: "s-mine", text: "Your next meeting is at 3." }, ctx);
  expect(out).toEqual({ said: true });
  expect(spoken()).toEqual(["Your next meeting is at 3."]);
});

test("never into someone else's session", async () => {
  const { ctx, spoken } = context(true);
  const out = await say("u_other", { sessionId: "s-mine", text: "hi" }, ctx);
  expect(out).toEqual({ said: false });
  expect(spoken()).toEqual([]);
});

test("a session that is no longer live says nothing", async () => {
  const { ctx, spoken } = context(false);
  const out = await say("u_me", { sessionId: "s-mine", text: "hi" }, ctx);
  expect(out).toEqual({ said: false });
  expect(spoken()).toEqual([]);
});
