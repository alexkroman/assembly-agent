import { createWorkflowContext, type FetchRouteRequest } from "@alexkroman1/aai/testing";
import { installStubClientInbox, installStubSpeech } from "@alexkroman1/aai/testing/vitest";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { noticesOf } from "../../test/helpers/notices.ts";
import { installFakeSupabase, stubSupabaseEnv } from "../../test/helpers/supabase.ts";
import { callFlow, callReport, placeCall } from "../../workflows/call.ts";

// The whole call run (workflows/call.ts callFlow) over a fake Supabase and a fake Twilio:
// a call is dialled only for a row still approved, at most once, its progress is queued
// while it goes, and how it ended is queued for the agent of whoever asked, whatever happened.

type Row = Record<string, unknown>;
type Twilio = "accept" | { status: number; code?: number; message?: string };

beforeEach(() => {
  stubSupabaseEnv({
    TWILIO_ACCOUNT_SID: "AC_test",
    TWILIO_AUTH_TOKEN: "token_test",
    TWILIO_FROM_NUMBER: "+15550000000",
  });
});
afterEach(() => vi.unstubAllEnvs());

const approved = (fields: Row = {}): Row => ({
  id: "call_1",
  client_id: "u_me",
  to_number: "+15551234567",
  callee: "Luigi's",
  status: "approved",
  twilio_sid: null,
  outcome: null,
  ...fields,
});

/**
 * Supabase holding `rows` (and the calling agent's URL unless `noCaller`), and a Twilio
 * that answers the dial with `dial` and each status read with the next of `statuses`
 * (the last repeats). `onStatus` runs on each read, as the calling agent writing the row.
 */
function world(opts: {
  rows?: Row[];
  dial?: Twilio;
  statuses?: (string | number)[];
  onStatus?: (read: number, row: Row | undefined, rows: Row[]) => void;
  noCaller?: boolean;
  extra?: (req: FetchRouteRequest) => { status: number; body?: unknown } | undefined;
}) {
  const dials: FetchRouteRequest[] = [];
  let reads = 0;
  const statuses = opts.statuses ?? ["completed"];
  const twilio = (req: FetchRouteRequest) => {
    if (req.host !== "api.twilio.com") return opts.extra?.(req);
    if (req.method === "POST") {
      dials.push(req);
      const dial = opts.dial ?? "accept";
      if (dial !== "accept") return { status: dial.status, body: dial };
      return { status: 201, body: { sid: `CA${dials.length}`, status: "queued" } };
    }
    reads++;
    opts.onStatus?.(reads, db.tables.calls?.[0], db.tables.calls ?? []);
    const s = statuses[Math.min(reads, statuses.length) - 1];
    return typeof s === "number"
      ? { status: s, body: { message: "down" } }
      : { body: { status: s } };
  };
  const db = installFakeSupabase(
    {
      calls: opts.rows ?? [approved()],
      settings: opts.noCaller ? [] : [{ key: "caller_url", value: "https://caller.test" }],
    },
    [twilio],
  );
  queued = () => noticesOf(db);
  return { db, dials, row: () => db.tables.calls?.[0], reads: () => reads };
}

/** The notices the latest world() has queued. */
let queued: () => Row[] = () => [];

/** Run the flow with steps executed; returns what was queued for their agent to say. */
async function run() {
  const speech = installStubSpeech();
  const inbox = installStubClientInbox();
  const ctx = createWorkflowContext({ runId: "wrun_c" });
  const out = await callFlow({ callId: "call_1", clientId: "u_me" }, ctx);
  const notices = queued();
  const said = notices.map((n) => ({ clientId: n.client_id, text: n.text }));
  return { out, said, notices, ctx, spoken: speech.calls, woken: inbox.calls };
}

describe("another user's call", () => {
  test("is never dialled, changed, or named, even approved", async () => {
    const w = world({ rows: [approved({ client_id: "u_other", callee: "Dr. Patel" })] });
    const { said } = await run();
    expect(w.dials).toEqual([]);
    expect(w.row()).toMatchObject({ status: "approved", client_id: "u_other" });
    // Read as no row at all: said as not approved, its callee never named.
    expect(said).toEqual([
      { clientId: "u_me", text: expect.stringContaining("no longer approved") },
    ]);
    expect(JSON.stringify(said)).not.toContain("Patel");
  });

  test("one already dialling hands back no sid", async () => {
    world({ rows: [approved({ client_id: "u_other", status: "dialing", twilio_sid: "CA_x" })] });
    expect(await placeCall("call_1", "u_me")).toEqual({
      failed: "the call was no longer approved",
    });
  });
});

describe("a call that goes through", () => {
  test("dials once, tells them as it goes, and queues the outcome for this user", async () => {
    const w = world({
      statuses: ["ringing", "in-progress", "in-progress"],
      onStatus: (read, row) => {
        if (!row) return;
        if (read === 2) Object.assign(row, { status: "in_progress", owner_questions: [] });
        if (read === 3) Object.assign(row, { status: "ended", outcome: "Booked for 7:15." });
      },
    });
    const { out, said, notices, ctx, spoken, woken } = await run();
    expect(w.dials).toHaveLength(1);
    // The calling agent finds the row by the id passed on the call.
    expect(w.dials[0]?.body).toContain("call_1");
    expect(said).toEqual([
      { clientId: "u_me", text: "Luigi's picked up." },
      { clientId: "u_me", text: "I called Luigi's. Booked for 7:15." },
    ]);
    // Progress is only worth saying while the call can last; the outcome never expires.
    expect(notices).toEqual([
      expect.objectContaining({
        id: "call_1:answered",
        event: "call",
        expires_at: expect.any(String),
      }),
      expect.objectContaining({ id: "wrun_c:announce#0", event: "call", data: {} }),
    ]);
    expect(notices[1]).not.toHaveProperty("expires_at");
    // Queued only: nothing is synthesized here, and each notice wakes the page once.
    expect(spoken).toEqual([]);
    expect(woken.map((c) => c.notice.id)).toEqual(["call_1:answered", "wrun_c:announce#0"]);
    expect(out).toEqual({ said: "I called Luigi's. Booked for 7:15.", twilio: "in-progress" });
    expect(ctx.steps.filter((s) => s.name === "check")).toHaveLength(3);
    expect(ctx.steps.find((s) => s.name === "dial")?.maxAttempts).toBe(3);
    expect(w.row()).toMatchObject({ status: "ended", twilio_sid: "CA1", answered_told: true });
  });

  test("over on Twilio's side with the row still open: the row is closed, and told plainly", async () => {
    const w = world({ statuses: ["completed"] });
    const { said } = await run();
    expect(w.row()).toMatchObject({ status: "ended", ended_at: expect.any(String) });
    expect(w.row()).not.toHaveProperty("error");
    expect(said.at(-1)?.text).toBe(
      "I called Luigi's, but the call ended before I could get an answer.",
    );
  });

  test("never answered: the row is failed with why, and they're told", async () => {
    const w = world({ statuses: ["no-answer"] });
    const { said } = await run();
    expect(w.row()).toMatchObject({ status: "failed", error: "the call was no-answer" });
    expect(said.at(-1)?.text).toBe("Luigi's didn't answer.");
  });

  test("a row the calling agent already closed is left as it wrote it", async () => {
    const w = world({
      statuses: ["in-progress"],
      onStatus: (_read, row) => {
        if (row) Object.assign(row, { status: "failed", error: "agent crashed" });
      },
    });
    const { said } = await run();
    expect(w.row()).toMatchObject({ status: "failed", error: "agent crashed" });
    expect(said.at(-1)?.text).toBe(
      "I called Luigi's, but the call ended before I could get an answer.",
    );
  });

  test("a call that never ends is given up on after the limit, without hanging up the row", async () => {
    // Twilio's status read failing reads as "unknown": not over, so it keeps checking.
    const w = world({ statuses: [500] });
    const { said, ctx, out } = await run();
    expect(w.dials).toHaveLength(1);
    expect(w.reads()).toBeGreaterThan(30);
    expect(ctx.slept.length).toBe(w.reads() - 1);
    expect(out.twilio).toBe("unknown");
    expect(said.at(-1)?.text).toBe(
      "The call to Luigi's is taking too long to finish; check the page for the transcript.",
    );
    expect(w.row()?.status).toBe("dialing");
  });
});

test("a row gone mid-call is not recreated, and the call is still reported", async () => {
  const w = world({
    statuses: ["in-progress", "completed"],
    onStatus: (read, _row, rows) => {
      if (read === 1) rows.splice(0);
    },
  });
  const { said } = await run();
  expect(w.db.tables.calls).toEqual([]);
  expect(w.db.requests().filter((r) => r.startsWith("PATCH")).length).toBe(2);
  expect(said.at(-1)?.text).toBe("I called them, but the call ended before I could get an answer.");
});

describe("a call that is not placed", () => {
  test("a row that is no longer approved is never dialled", async () => {
    for (const status of ["draft", "expired", "ended"]) {
      const w = world({ rows: [approved({ status })] });
      const { said, ctx } = await run();
      expect(w.dials).toHaveLength(0);
      expect(ctx.steps.map((s) => s.name)).toEqual(["dial", "callee", "announce"]);
      expect(said.at(-1)?.text).toBe("I couldn't call Luigi's: the call was no longer approved.");
    }
  });

  test("a call that doesn't exist is never dialled, and named as them", async () => {
    const w = world({ rows: [] });
    const { said } = await run();
    expect(w.dials).toHaveLength(0);
    expect(said.at(-1)?.text).toBe("I couldn't call them: the call was no longer approved.");
  });

  test("no number to call from: the row is failed and they're told the setup gap", async () => {
    vi.stubEnv("TWILIO_FROM_NUMBER", "  ");
    const w = world({});
    const { said } = await run();
    expect(w.dials).toHaveLength(0);
    expect(w.row()).toMatchObject({ status: "failed", error: "TWILIO_FROM_NUMBER is not set" });
    expect(said.at(-1)?.text).toContain("calling isn't set up yet");
  });

  test("no calling agent running: the row is failed and they're told so", async () => {
    const w = world({ noCaller: true });
    const { said } = await run();
    expect(w.dials).toHaveLength(0);
    expect(w.row()).toMatchObject({ status: "failed", error: "calling agent not running" });
    expect(said.at(-1)?.text).toContain("the calling agent isn't running");
  });

  test("another run claimed it first: this one doesn't dial", async () => {
    const w = world({
      extra: (req) =>
        req.method === "PATCH" && req.searchParams.get("status") === "eq.approved"
          ? { status: 200, body: [] }
          : undefined,
    });
    expect(await placeCall("call_1", "u_me")).toEqual({
      failed: "the call was no longer approved",
    });
    expect(w.dials).toHaveLength(0);
  });

  test("Twilio refusing for good (a trial account's unverified number) is said, not retried", async () => {
    const w = world({ dial: { status: 400, code: 21_219, message: "unverified number" } });
    const out = await placeCall("call_1", "u_me");
    expect(out).toEqual({ failed: expect.stringContaining("verified on the account") });
    expect(w.dials).toHaveLength(1);
    expect(w.row()).toMatchObject({ status: "failed", error: expect.any(String) });
  });

  test("missing Twilio credentials are said, not retried", async () => {
    vi.stubEnv("TWILIO_AUTH_TOKEN", "");
    const w = world({});
    const out = await placeCall("call_1", "u_me");
    expect(out).toEqual({ failed: expect.stringMatching(/TWILIO/) });
    expect(w.dials).toHaveLength(0);
    expect(w.row()?.status).toBe("failed");
  });
});

test("dialled but the sid couldn't be saved: still reported as dialled, never redialled", async () => {
  const w = world({
    extra: (req) =>
      req.method === "PATCH" && String(req.body).includes("twilio_sid")
        ? { status: 500, body: { message: "db down" } }
        : undefined,
  });
  expect(await placeCall("call_1", "u_me")).toEqual({ sid: "CA1" });
  expect(w.row()).toMatchObject({ status: "dialing", twilio_sid: null });
});

test("how a call that didn't connect is reported", () => {
  const dialled = { sid: "CA1" };
  expect(callReport("Luigi's", dialled, { over: true, twilio: "busy" })).toBe(
    "Luigi's was busy. Want me to try again later?",
  );
  for (const twilio of ["failed", "canceled"])
    expect(callReport("Luigi's", dialled, { over: true, twilio })).toBe(
      "The call to Luigi's didn't go through.",
    );
});
