import { createToolContext, runTool } from "@alexkroman1/aai/testing";
import {
  installStubClientInbox,
  installStubFetchRoutes,
  installStubSpeech,
  installStubWorkflows,
} from "@alexkroman1/aai/testing/vitest";
import { describe, expect, test } from "vitest";
import { call } from "#src/shared.ts";
import { noticesOf } from "#test/helpers/notices.ts";
import { installFakeSupabase, SUPABASE_ENV } from "#test/helpers/supabase.ts";
import callStatus from "../../tools/call_status.ts";
import placeCall from "../../tools/place_call.ts";
import prepareCall from "../../tools/prepare_call.ts";
import stop from "../../tools/stop.ts";
import updateCall from "../../tools/update_call.ts";
import { tellLive } from "../../workflows/call.ts";
import type { CallRow } from "./calls.ts";

// The call tools from the speaker's side: place_call starts a call ONLY for a draft this
// session made and this speaker owns (nothing is started otherwise), prepare_call never
// dials and refuses what it can't call, call_status and update_call only ever reach this
// user's own call, and stop stops everything without a word.

const env = SUPABASE_ENV;
const now = new Date().toISOString();
const draft = (fields: Record<string, unknown> = {}) => ({
  id: "call_1",
  client_id: "u_me",
  session_id: "s1",
  status: "draft",
  callee: "Luigi's",
  goal: "book a table for two",
  created_at: now,
  ...fields,
});

describe("place_call", () => {
  test("approves this session's own draft and starts its call for this speaker", async () => {
    const db = installFakeSupabase({ calls: [draft()] });
    const workflows = installStubWorkflows({ runId: "wrun_call" });
    const ctx = createToolContext({ env, clientId: "u_me", sessionId: "s1", workflows });
    expect(await runTool(placeCall, { call_id: "call_1" }, ctx)).toEqual({ calling: "Luigi's" });
    expect(db.tables.calls?.[0]).toMatchObject({ status: "approved" });
    expect(workflows.start).toHaveBeenCalledWith(
      call,
      { callId: "call_1", clientId: "u_me" },
      { key: "u_me", label: "Call Luigi's: book a table for two" },
    );
  });

  test("another speaker's draft is refused and nothing is started", async () => {
    const db = installFakeSupabase({ calls: [draft({ client_id: "u_other" })] });
    const workflows = installStubWorkflows();
    const ctx = createToolContext({ env, clientId: "u_me", sessionId: "s1", workflows });
    expect(await runTool(placeCall, { call_id: "call_1" }, ctx)).toMatchObject({
      error: expect.stringContaining("another conversation"),
    });
    expect(workflows.start).not.toHaveBeenCalled();
    expect(db.tables.calls?.[0]).toMatchObject({ status: "draft" });
  });

  test("with no speaker or page, nothing is read or started", async () => {
    const net = installStubFetchRoutes({});
    const workflows = installStubWorkflows();
    const out = await runTool(placeCall, { call_id: "call_1" }, createToolContext({ workflows }));
    expect(out).toMatchObject({ error: expect.stringContaining("speaker or the page") });
    expect(net.hits).toEqual([]);
    expect(workflows.start).not.toHaveBeenCalled();
  });
});

describe("prepare_call", () => {
  test("only drafts: the read-back names the caller as an AI and what it may agree to", async () => {
    const db = installFakeSupabase({ profile: [] });
    const ctx = createToolContext({ env, clientId: "u_me", sessionId: "s1" });
    const out = await runTool(
      prepareCall,
      {
        callee: "Luigi's",
        phone: "(503) 555-0199",
        goal: "book a table for two at 7",
        may_agree: "any time 6:30-7:30",
        must_not: "give my phone number",
      },
      ctx,
    );
    expect(out).toMatchObject({
      call_id: expect.stringMatching(/^call_/),
      read_back: expect.stringContaining("AI assistant calling for you"),
    });
    expect(JSON.stringify(out)).toContain("I may agree to: any time 6:30-7:30.");
    expect(db.tables.calls).toEqual([
      expect.objectContaining({
        client_id: "u_me",
        session_id: "s1",
        to_number: "+15035550199",
        may_agree: "any time 6:30-7:30",
        must_not: "give my phone number",
        owner_name: "",
      }),
    ]);
    // A draft has no status of its own here: the database defaults it, never "approved".
    expect(db.tables.calls?.[0]).not.toHaveProperty("status");
  });

  test("a profile that can't be read still drafts, calling for 'you'", async () => {
    installStubFetchRoutes({
      "GET supabase.test": { status: 500, body: { message: "down" } },
      "POST supabase.test": { status: 201 },
    });
    const out = await runTool(
      prepareCall,
      { callee: "Dr. Lee", phone: "503 555 0199", goal: "book a cleaning", offer_times: ["9 AM"] },
      createToolContext({ env, clientId: "u_me" }),
    );
    expect(JSON.stringify(out)).toContain("calling for you");
    expect(JSON.stringify(out)).toContain("I'll offer only these times: 9 AM.");
  });

  test("a number it can't call is refused before anything is written", async () => {
    const net = installStubFetchRoutes({});
    const out = await runTool(
      prepareCall,
      { callee: "Luigi's", phone: "pizza", goal: "book a table" },
      createToolContext({ env, clientId: "u_me" }),
    );
    expect(out).toMatchObject({ error: expect.stringContaining("area code") });
    expect(net.hits).toEqual([]);
  });

  test("with no speaker or page, nothing is drafted", async () => {
    const net = installStubFetchRoutes({});
    const out = await runTool(
      prepareCall,
      { callee: "Luigi's", phone: "503 555 0199", goal: "book a table" },
      createToolContext({ env }),
    );
    expect(out).toHaveProperty("error");
    expect(net.hits).toEqual([]);
  });
});

describe("call_status", () => {
  test("their own newest call only, with the outcome once it's over", async () => {
    const db = installFakeSupabase({
      calls: [
        {
          client_id: "u_me",
          callee: "Luigi's",
          status: "ended",
          transcript: null,
          outcome: "Booked for 7:15.",
          owner_questions: null,
          created_at: "2026-01-02",
        },
        {
          client_id: "u_other",
          callee: "Their dentist",
          status: "in_progress",
          transcript: [{ role: "them", text: "hello" }],
          outcome: null,
          owner_questions: null,
          created_at: "2026-01-03",
        },
      ],
    });
    const out = await runTool(callStatus, {}, createToolContext({ env, clientId: "u_me" }));
    expect(out).toEqual({ calling: "Luigi's", status: "ended", outcome: "Booked for 7:15." });
    expect(db.requests().every((r) => r.includes("client_id=eq.u_me"))).toBe(true);
  });

  test("blank questions and empty turns are dropped; none placed says so", async () => {
    installFakeSupabase({
      calls: [
        {
          client_id: "u_me",
          callee: "Luigi's",
          status: "in_progress",
          transcript: [{ role: "assistant" }],
          outcome: null,
          owner_questions: [{}],
          created_at: "2026-01-02",
        },
      ],
    });
    const ctx = createToolContext({ env, clientId: "u_me" });
    expect(await runTool(callStatus, {}, ctx)).toEqual({
      calling: "Luigi's",
      status: "in_progress",
      untrusted_from_call: { recently_said: [{ who: "your caller", said: "" }] },
    });
    installFakeSupabase({
      calls: [
        {
          client_id: "u_me",
          callee: "Luigi's",
          status: "in_progress",
          transcript: [],
          outcome: null,
          owner_questions: [{ text: "Is 7:30 OK?" }],
          created_at: "2026-01-02",
        },
      ],
    });
    expect(await runTool(callStatus, {}, ctx)).toMatchObject({
      untrusted_from_call: { asked_you: ["Is 7:30 OK?"] },
    });
    installFakeSupabase({ calls: [] });
    expect(await runTool(callStatus, {}, ctx)).toMatchObject({
      error: "You haven't placed a call yet.",
    });
  });

  test("with no signed-in speaker, nothing is read", async () => {
    const net = installStubFetchRoutes({});
    expect(await runTool(callStatus, {}, createToolContext({ env }))).toHaveProperty("error");
    expect(net.hits).toEqual([]);
  });
});

test("update_call with no signed-in speaker reaches no call", async () => {
  const net = installStubFetchRoutes({});
  const out = await runTool(updateCall, { update: "four works" }, createToolContext({ env }));
  expect(out).toHaveProperty("error");
  expect(net.hits).toEqual([]);
});

test("stop tells the device to stop, and says nothing", async () => {
  const ctx = createToolContext({ clientId: "u_me" });
  expect(await runTool(stop, {}, ctx)).toEqual({ stopped: true });
  expect(ctx.sent).toEqual([{ event: "stop", data: {} }]);
  expect(ctx.said).toEqual([]);
});

describe("while the call goes", () => {
  const row = (fields: Partial<CallRow>): CallRow => ({
    id: "call_1",
    client_id: "u_me",
    session_id: "s1",
    to_number: "+15551234567",
    callee: "Luigi's",
    goal: "g",
    may_agree: "",
    must_not: "",
    owner_name: "",
    status: "dialing",
    twilio_sid: "CA1",
    outcome: null,
    error: null,
    transcript: [],
    created_at: now,
    ...fields,
  });

  test("the other side's quotes are neutralised and blank questions skipped", async () => {
    const speech = installStubSpeech();
    installStubClientInbox();
    const db = installFakeSupabase({ calls: [row({})] });
    await tellLive(
      { env },
      row({
        answered_told: true,
        owner_questions: [{ text: "  " }, { text: 7 }, { text: 'Is "patio" “ok”?' }],
      }),
      "in-progress",
      "u_me",
    );
    expect(noticesOf(db)).toEqual([
      expect.objectContaining({
        client_id: "u_me",
        id: "call_1:q2",
        event: "call",
        text: "Luigi's is asking: \"Is 'patio' 'ok'?\" Tell me your answer and I'll pass it on.",
      }),
    ]);
    expect(speech.calls).toEqual([]);
    expect(db.tables.calls?.[0]).toMatchObject({ questions_told: 3 });
  });

  test("still ringing: nothing is queued about picking up", async () => {
    const inbox = installStubClientInbox();
    const db = installFakeSupabase({ calls: [row({})] });
    await tellLive({ env }, row({}), "ringing", "u_me");
    expect(inbox.calls).toEqual([]);
    expect(noticesOf(db)).toEqual([]);
  });

  test("picked up while their page is offline: queued and marked told all the same", async () => {
    installStubClientInbox({ answer: "offline" });
    const db = installFakeSupabase({ calls: [row({})] });
    await tellLive({ env }, row({ status: "in_progress" }), "ringing", "u_me");
    // The row is the delivery: the page finds it when it's back, while the call lasts.
    expect(noticesOf(db)).toEqual([
      expect.objectContaining({
        id: "call_1:answered",
        text: "Luigi's picked up.",
        expires_at: expect.any(String),
      }),
    ]);
    expect(db.tables.calls?.[0]).toMatchObject({ answered_told: true });
  });
});

describe("the read-back reads right, whatever the model passed", () => {
  test("no doubled number, no repeated call, no capital after 'and', one period", async () => {
    installFakeSupabase({ profile: [] });
    const ctx = createToolContext({ env, clientId: "u_me", sessionId: "s1" });
    const out = (await runTool(
      prepareCall,
      {
        callee: "Alex at the number ending in 7-2-9-1",
        phone: "(503) 555-0199",
        goal: "Call Alex and find a time to meet that works with my schedule.",
        may_agree: "Wednesday after noon.",
      },
      ctx,
    )) as { read_back: string };
    expect(out.read_back.match(/number ending/g)).toHaveLength(1);
    expect(out.read_back).toMatch(/^I'll call Alex at the number ending in/);
    expect(out.read_back).toContain("calling for you, and find a time to meet");
    expect(out.read_back).not.toMatch(/\.\./);
    expect(out.read_back).toContain("I may agree to: Wednesday after noon. ");
  });

  test("a bare number is a call: no name to ask for, and the read-back names the number", async () => {
    const db = installFakeSupabase({ profile: [] });
    const ctx = createToolContext({ env, clientId: "u_me", sessionId: "s1" });
    const out = (await runTool(
      prepareCall,
      { phone: "503 555 0188", goal: "Say 'have a nice day' and then hang up." },
      ctx,
    )) as { read_back: string };
    expect(out.read_back).toMatch(/^I'll call the number ending in 0 1 8 8, say I'm an AI/);
    expect(db.tables.calls?.[0]).toMatchObject({ callee: "the number ending in 0 1 8 8" });
  });

  test("a quoted line to say, and a goal that isn't a command", async () => {
    const { calleeName, goalClause } = await import("../../tools/prepare_call.ts");
    expect(goalClause('Say, "Have a nice day," and then hang up.', "the person")).toBe(
      'say, "Have a nice day," and then hang up',
    );
    expect(goalClause("A table for 4 at 7 PM tonight", "Luigi's")).toBe(
      "ask about a table for 4 at 7 PM tonight",
    );
    expect(calleeName("the person at the number you gave")).toBe("the person");
    expect(calleeName("Dr. Lee at 503-555-0199")).toBe("Dr. Lee");
    expect(calleeName("Luigi's")).toBe("Luigi's");
    // Nothing left after the number: the callee as given.
    expect(calleeName(" at the number ending in 7291")).toBe("at the number ending in 7291");
    expect(goalClause("Reservations for Friday", "Luigi's")).toBe(
      "ask about Reservations for Friday",
    );
  });
});
