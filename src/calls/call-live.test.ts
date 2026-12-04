import { createToolContext, runTool } from "@alexkroman1/aai/testing";
import {
  installStubClientInbox,
  installStubFetchRoutes,
  installStubSpeech,
} from "@alexkroman1/aai/testing/vitest";
import { expect, test } from "vitest";
import callStatus from "../../tools/call_status.ts";
import { tellLive } from "../../workflows/call.ts";
import type { CallRow } from "./calls.ts";

const env = { SUPABASE_URL: "http://supabase.test", SUPABASE_SECRET_KEY: "sb_secret_test" };
const db = { env };
const call = (fields: Partial<CallRow>): CallRow =>
  ({
    id: "call_1",
    client_id: "u_me",
    callee: "Luigi's",
    status: "in_progress",
    ...fields,
  }) as CallRow;

/** The notices a check queued, as Supabase was asked to write them. */
function queued(net: ReturnType<typeof installStubFetchRoutes>) {
  return net
    .to("POST supabase.test")
    .map((r) => JSON.parse(String(r.body)) as { id: string; text: string; event: string });
}

test("queues they picked up once, and each new question in order, each under its own id", async () => {
  const speech = installStubSpeech();
  const inbox = installStubClientInbox();
  const net = installStubFetchRoutes({
    "PATCH supabase.test": { status: 204 },
    "POST supabase.test": { status: 201 },
  });
  await tellLive(
    db,
    call({
      owner_questions: [{ text: "Is 7:30 OK?" }, { text: "Inside or patio?" }],
      questions_told: 0,
    }),
    "in-progress",
    "u_me",
  );
  expect(queued(net).map(({ id, event, text }) => ({ id, event, text }))).toEqual([
    { id: "call_1:answered", event: "call", text: "Luigi's picked up." },
    {
      id: "call_1:q0",
      event: "call",
      text: "Luigi's is asking: \"Is 7:30 OK?\" Tell me your answer and I'll pass it on.",
    },
    {
      id: "call_1:q1",
      event: "call",
      text: "Luigi's is asking: \"Inside or patio?\" Tell me your answer and I'll pass it on.",
    },
  ]);
  // Each wakes the page to fetch it; nothing is synthesized here.
  expect(inbox.calls.map((c) => c.notice.id)).toEqual([
    "call_1:answered",
    "call_1:q0",
    "call_1:q1",
  ]);
  expect(speech.calls).toEqual([]);
  const patches = net.to("PATCH supabase.test").map((r) => JSON.parse(String(r.body)));
  expect(patches).toEqual([{ answered_told: true }, { questions_told: 1 }, { questions_told: 2 }]);
});

test("what was already told isn't queued again", async () => {
  const inbox = installStubClientInbox();
  const net = installStubFetchRoutes({
    "PATCH supabase.test": { status: 204 },
    "POST supabase.test": { status: 201 },
  });
  await tellLive(
    db,
    call({ answered_told: true, owner_questions: [{ text: "Is 7:30 OK?" }], questions_told: 1 }),
    "in-progress",
    "u_me",
  );
  expect(queued(net)).toEqual([]);
  expect(inbox.calls).toEqual([]);
});

test("a notice that can't be queued now is not marked told, so it's tried on the next check", async () => {
  installStubClientInbox();
  const net = installStubFetchRoutes({
    "PATCH supabase.test": { status: 204 },
    "POST supabase.test": { status: 500, body: { message: "db down" } },
  });
  await tellLive(
    db,
    call({ answered_told: true, owner_questions: [{ text: "Is 7:30 OK?" }, { text: "Patio?" }] }),
    "in-progress",
    "u_me",
  );
  // The first question failed to queue: the second waits behind it.
  expect(net.to("POST supabase.test")).toHaveLength(1);
  expect(net.to("PATCH supabase.test")).toEqual([]);
});

test("a page too busy to take the wake-up still has it queued and marked told", async () => {
  installStubClientInbox({ answer: "busy" });
  const net = installStubFetchRoutes({
    "PATCH supabase.test": { status: 204 },
    "POST supabase.test": { status: 201 },
  });
  await tellLive(
    db,
    call({ answered_told: true, owner_questions: [{ text: "Is 7:30 OK?" }] }),
    "in-progress",
    "u_me",
  );
  expect(queued(net).map((n) => n.id)).toEqual(["call_1:q0"]);
  expect(net.to("PATCH supabase.test").map((r) => JSON.parse(String(r.body)))).toEqual([
    { questions_told: 1 },
  ]);
});

test("call_status sums up their newest call", async () => {
  installStubFetchRoutes({
    "GET supabase.test": (req) => ({
      body:
        req.searchParams.get("client_id") === "eq.u_me"
          ? [
              {
                callee: "Luigi's",
                status: "in_progress",
                transcript: [
                  { role: "assistant", text: "Hi, a table for two at 7?" },
                  { role: "them", text: "We have 7:30." },
                ],
                outcome: null,
                owner_questions: [{ text: "Is 7:30 OK?" }],
              },
            ]
          : [],
    }),
  });
  const out = await runTool(callStatus, {}, createToolContext({ env, clientId: "u_me" }));
  expect(out).toMatchObject({
    calling: "Luigi's",
    status: "in_progress",
    untrusted_from_call: {
      recently_said: [
        { who: "your caller", said: "Hi, a table for two at 7?" },
        { who: "Luigi's", said: "We have 7:30." },
      ],
      asked_you: ["Is 7:30 OK?"],
    },
  });
});
