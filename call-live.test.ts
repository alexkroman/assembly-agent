import { createToolContext, runTool } from "@alexkroman1/aai/testing";
import { installStubClientInbox, installStubSpeech } from "@alexkroman1/aai/testing/vitest";
import { expect, test } from "vitest";
import type { CallRow } from "./calls.ts";
import { installFetchRoutes } from "./test-fetch.ts";
import callStatus from "./tools/call_status.ts";
import { tellLive } from "./workflows/call.ts";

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

test("says they picked up once, and each new question in order", async () => {
  installStubSpeech({ pcmBytes: 3200 });
  const inbox = installStubClientInbox();
  const net = installFetchRoutes({ "PATCH supabase.test": { status: 204 } });
  await tellLive(
    db,
    call({
      owner_questions: [{ text: "Is 7:30 OK?" }, { text: "Inside or patio?" }],
      questions_told: 0,
    }),
    "in-progress",
    "u_me",
  );
  const said = inbox.calls.map((c) => (c.notice as { data?: { said?: string } }).data?.said);
  expect(said).toEqual([
    "Luigi's picked up.",
    "Luigi's is asking: \"Is 7:30 OK?\" Tell me your answer and I'll pass it on.",
    "Luigi's is asking: \"Inside or patio?\" Tell me your answer and I'll pass it on.",
  ]);
  const patches = net.to("PATCH supabase.test").map((r) => JSON.parse(String(r.body)));
  expect(patches).toEqual([{ answered_told: true }, { questions_told: 1 }, { questions_told: 2 }]);
});

test("what was already said isn't said again", async () => {
  installStubSpeech({ pcmBytes: 3200 });
  const inbox = installStubClientInbox();
  installFetchRoutes({ "PATCH supabase.test": { status: 204 } });
  await tellLive(
    db,
    call({ answered_told: true, owner_questions: [{ text: "Is 7:30 OK?" }], questions_told: 1 }),
    "in-progress",
    "u_me",
  );
  expect(inbox.calls).toEqual([]);
});

test("a page that can't take it now hears it on the next check", async () => {
  installStubSpeech({ pcmBytes: 3200 });
  installStubClientInbox({ answer: "busy" } as never);
  const net = installFetchRoutes({ "PATCH supabase.test": { status: 204 } });
  await tellLive(
    db,
    call({ answered_told: true, owner_questions: [{ text: "Is 7:30 OK?" }] }),
    "in-progress",
    "u_me",
  );
  expect(net.to("PATCH supabase.test")).toEqual([]);
});

test("call_status sums up their newest call", async () => {
  installFetchRoutes({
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
