import type { FetchRouteRequest } from "@alexkroman1/aai/testing";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { installFakeSupabase, SUPABASE_ENV } from "./test-supabase.ts";
import { placeCall, UNCONFIRMED_DIAL } from "./workflows/call.ts";

// workflows/call.ts placeCall: a call is dialled AT MOST ONCE. The row is claimed
// (approved → dialing) before Twilio is asked; a retry after Twilio refused (5xx) gives
// the claim back and may dial, but a retry after Twilio never answered must not, because
// that call may already be ringing.

beforeEach(() => {
  for (const [k, v] of Object.entries(SUPABASE_ENV)) vi.stubEnv(k, v);
  vi.stubEnv("TWILIO_ACCOUNT_SID", "AC_test");
  vi.stubEnv("TWILIO_AUTH_TOKEN", "token_test");
  vi.stubEnv("TWILIO_FROM_NUMBER", "+15550000000");
});
afterEach(() => vi.unstubAllEnvs());

const approved = (fields: Record<string, unknown> = {}) => ({
  id: "call_1",
  client_id: "u_me",
  to_number: "+15551234567",
  callee: "Luigi's",
  status: "approved",
  twilio_sid: null,
  ...fields,
});

/** Supabase with the call row, and Twilio answering each dial with the next of `answers`. */
function world(row: Record<string, unknown>, answers: ("accept" | "timeout" | 503)[]) {
  const dials: FetchRouteRequest[] = [];
  const twilio = (req: FetchRouteRequest) => {
    if (req.host !== "api.twilio.com") return;
    dials.push(req);
    const answer = answers[dials.length - 1] ?? "accept";
    if (answer === "timeout") throw new TypeError("fetch failed");
    if (answer === 503) return { status: 503, body: { message: "Service Unavailable" } };
    return { status: 201, body: { sid: `CA${dials.length}`, status: "queued" } };
  };
  const db = installFakeSupabase(
    { calls: [row], settings: [{ key: "caller_url", value: "https://caller.test" }] },
    [twilio],
  );
  const call = () => db.tables.calls?.[0];
  return { db, dials, call };
}

test("claims the call before dialling, dials once, and keeps the sid", async () => {
  const { db, dials, call } = world(approved(), ["accept"]);
  expect(await placeCall("call_1", "u_me")).toEqual({ sid: "CA1" });
  expect(dials).toHaveLength(1);
  expect(call()).toMatchObject({ status: "dialing", twilio_sid: "CA1" });
  // The claim is a conditional update, made before Twilio was asked.
  const claim = db
    .requests()
    .findIndex((r) => r.startsWith("PATCH /calls?id=eq.call_1&status=eq.approved"));
  expect(claim).toBeGreaterThanOrEqual(0);
});

test("Twilio never answered: not redialled, and said plainly", async () => {
  const { dials, call } = world(approved(), ["timeout", "accept"]);
  expect(await placeCall("call_1", "u_me")).toEqual({ failed: UNCONFIRMED_DIAL });
  expect(call()).toMatchObject({ status: "failed" });
  // Whatever runs it again (a step retry, a second run) never dials.
  await placeCall("call_1", "u_me");
  expect(dials).toHaveLength(1);
});

test("Twilio refused (503): the claim is given back, so the retry dials", async () => {
  const { dials, call } = world(approved(), [503, "accept"]);
  await expect(placeCall("call_1", "u_me")).rejects.toThrow();
  expect(call()).toMatchObject({ status: "approved", twilio_sid: null });
  expect(await placeCall("call_1", "u_me")).toEqual({ sid: "CA2" });
  expect(dials).toHaveLength(2);
});

test("a retry of a call already dialled answers with its sid and does not dial", async () => {
  const { dials } = world(approved({ status: "dialing", twilio_sid: "CA9" }), []);
  expect(await placeCall("call_1", "u_me")).toEqual({ sid: "CA9" });
  expect(dials).toHaveLength(0);
});

test("claimed but never confirmed (a crash mid-dial): not dialled again", async () => {
  const { dials } = world(approved({ status: "dialing" }), []);
  expect(await placeCall("call_1", "u_me")).toEqual({ failed: UNCONFIRMED_DIAL });
  expect(dials).toHaveLength(0);
});
