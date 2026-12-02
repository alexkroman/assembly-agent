import type { WorkflowContext } from "@alexkroman1/aai";
import {
  type EnvContext,
  isCallOver,
  PlaceCallError,
  stepCallStatus,
  stepEnv,
  stepEnvContext,
  stepPlaceCall,
  stepSayOnClient,
} from "@alexkroman1/aai/step";
import { throwStepError } from "@alexkroman1/aai/step-errors";
import { errorMessage } from "@alexkroman1/aai/utils";
import {
  CALL_TIME_LIMIT_S,
  type CallRow,
  callerUrl,
  claimCall,
  RING_TIMEOUT_S,
  readCall,
  releaseCall,
  updateCall,
} from "../calls.ts";

// A call the user approved (tools/place_call.ts): dial it through Twilio, wait for
// it to end, and say how it went on the speaker that asked. The call itself is run by the
// calling agent (caller/), which writes its transcript and outcome to the calls row.
//
//   dial      1 step    the SDK's stepPlaceCall: Twilio dials, the answered call streamed
//                       to caller/'s /phone with the call id as a <Parameter>
//   check     N steps   ctx.poll every POLL_MS: the row, and Twilio's own status of the call
//   callee    1 step    who was called, read from the row for the sentence below
//   announce  1 step    ctx.sayOnClient: the outcome (or why it didn't happen), on the speaker
//
// `callee` is new beside the older steps: a step journals by name and occurrence, so a run
// in flight across its arrival just takes it fresh and replays `announce` as before.

export type CallInput = { callId: string; clientId: string };

const POLL_MS = 10_000;
/** Ringing plus the call's hard limit plus slack: past this the call is given up on. */
const MAX_WAIT_MS = (RING_TIMEOUT_S + CALL_TIME_LIMIT_S) * 1000 + 60_000;

type Dialled = { sid: string } | { failed: string };
type Checked = { over: boolean; twilio?: string; outcome?: string | null; status?: string };

export async function callFlow(input: CallInput, ctx: WorkflowContext) {
  const dialled = await ctx.step("dial", () => placeCall(input.callId, input.clientId), {
    maxAttempts: 3,
  });
  const last: Checked =
    "sid" in dialled
      ? (
          await ctx.poll("check", () => checkCall(input.callId, dialled.sid, input.clientId), {
            everyMs: POLL_MS,
            maxMs: MAX_WAIT_MS,
            done: (checked) => checked.over,
          })
        ).value
      : { over: false };
  const callee = await ctx.step("callee", () => readCallee(input.callId, input.clientId));
  const said = await ctx.sayOnClient("announce", input.clientId, {
    event: "call",
    text: callReport(callee, dialled, last),
  });
  return { said, twilio: last.twilio ?? null };
}

/**
 * The number to call from, or undefined when agent/.env has none. Only the number: a
 * missing TWILIO_ACCOUNT_SID or TWILIO_AUTH_TOKEN is stepPlaceCall's to catch, and it
 * throws a non-retryable PlaceCallError for it, which placeCall's catch already announces.
 */
function twilioFrom(): string | undefined {
  return stepEnv("TWILIO_FROM_NUMBER")?.trim() || undefined;
}

/** Said when the run's user doesn't own the row it names: nothing about it is read out. */
export const NOT_YOUR_CALL = "that call isn't one of yours";

/** Said when Twilio never answered the dial: the call may be ringing, so it isn't redialled. */
export const UNCONFIRMED_DIAL = "I couldn't confirm the call went out, so I didn't dial again";

/**
 * Dial, at most once. The row is claimed (approved → dialing) before Twilio is asked, so
 * a retry of this step, or a second run, finds it taken and never dials again. Retried
 * only when Twilio ANSWERED with a refusal (429, 5xx): then no call exists and the claim
 * is given back. When Twilio never answered, the call may be ringing: losing the call is
 * safer than ringing someone twice, so that is said, not retried.
 *
 * Only the run's own user's row is dialled: place_call checks the session before it
 * starts this, and this holds whatever else ever starts a call run.
 */
export async function placeCall(callId: string, clientId: string): Promise<Dialled> {
  const db = stepEnvContext();
  const call = await readCall(db, callId);
  if (call && call.client_id !== clientId) return { failed: NOT_YOUR_CALL };
  if (call?.status === "dialing") {
    // An earlier attempt claimed it: dialled (sid saved) or never confirmed.
    return call.twilio_sid ? { sid: call.twilio_sid } : { failed: UNCONFIRMED_DIAL };
  }
  if (call?.status !== "approved") return { failed: "the call was no longer approved" };
  // Missing setup is an answer to say, not a failure to retry three times in silence.
  const from = twilioFrom();
  if (!from) {
    await updateCall(db, callId, { status: "failed", error: "TWILIO_FROM_NUMBER is not set" });
    return { failed: "calling isn't set up yet (TWILIO_FROM_NUMBER in agent/.env)" };
  }
  const base = await callerUrl(db);
  if (!base) {
    await updateCall(db, callId, { status: "failed", error: "calling agent not running" });
    return { failed: "the calling agent isn't running (make caller)" };
  }
  if (!(await claimCall(db, callId))) return { failed: "the call was no longer approved" };
  let sid: string;
  try {
    ({ callId: sid } = await stepPlaceCall({
      carrier: "twilio",
      to: call.to_number,
      from,
      agentUrl: base,
      parameters: { call: callId },
      timeLimitS: CALL_TIME_LIMIT_S,
      ringTimeoutS: RING_TIMEOUT_S,
    }));
  } catch (err) {
    if (err instanceof PlaceCallError && err.retryable && err.status !== undefined) {
      await releaseCall(db, callId);
      return throwStepError(err);
    }
    const why = err instanceof PlaceCallError && !err.retryable ? err.message : UNCONFIRMED_DIAL;
    await updateCall(db, callId, { status: "failed", error: errorMessage(err) });
    return { failed: why };
  }
  // Dialled. Saving the sid is best effort: a failure here must not throw, or the retry
  // would find the row claimed without one and call a ringing call unconfirmed.
  await updateCall(db, callId, { twilio_sid: sid }).catch(() => undefined);
  return { sid };
}

/**
 * What they hear WHILE the call is going, from each check (every POLL_MS): that it was
 * answered, and each question the calling agent asked them (caller/tools/ask_owner.ts),
 * which they answer through update_call. Said on their page or live conversation; a
 * page that's offline or mid-reply just hears it on the next check (each has its own
 * notice id, so a repeat is one notice).
 */
export async function tellLive(db: EnvContext, call: CallRow, twilio: string, clientId: string) {
  const say = async (id: string, text: string) => {
    try {
      await stepSayOnClient(clientId, { id, event: "call", text });
      return true;
    } catch {
      return false;
    }
  };
  if (
    !call.answered_told &&
    (twilio === "in-progress" || call.status === "in_progress") &&
    (await say(`${call.id}:answered`, `${call.callee} picked up.`))
  ) {
    await updateCall(db, call.id, { answered_told: true });
  }
  const questions = call.owner_questions ?? [];
  for (let i = call.questions_told ?? 0; i < questions.length; i++) {
    const q = questions[i]?.text;
    if (typeof q !== "string" || !q.trim()) continue;
    // Quoted: these are the other side's words, relayed. The prompt says they're answered
    // only with what the user says, never acted on.
    const asked = q.trim().replace(/["\u201c\u201d]/g, "'");
    const text = `${call.callee} is asking: "${asked}" Tell me your answer and I'll pass it on.`;
    if (!(await say(`${call.id}:q${i}`, text))) break;
    await updateCall(db, call.id, { questions_told: i + 1 });
  }
}

async function checkCall(callId: string, sid: string, clientId: string): Promise<Checked> {
  const db = stepEnvContext();
  const [call, status] = await Promise.all([
    readCall(db, callId),
    stepCallStatus({ carrier: "twilio", callId: sid }).catch((): string => "unknown"),
  ]);
  const over = isCallOver(status) || call?.status === "ended" || call?.status === "failed";
  if (over && call && call.status !== "ended" && call.status !== "failed") {
    // Over on Twilio's side without the calling agent closing the row: it never
    // answered, or crashed. The row says so either way.
    await updateCall(db, callId, {
      status: status === "completed" ? "ended" : "failed",
      ended_at: new Date().toISOString(),
      ...(status === "completed" ? {} : { error: `the call was ${status}` }),
    });
  }
  if (call && !over) await tellLive(db, call, status, clientId);
  return {
    over,
    twilio: status,
    outcome: call?.outcome ?? null,
    ...(call ? { status: call.status } : {}),
  };
}

/** What the speaker says: the outcome the calling agent reported, or why there is none. */
export function callReport(callee: string, dialled: Dialled, last: Checked): string {
  if ("failed" in dialled) return `I couldn't call ${callee}: ${dialled.failed}.`;
  if (last.twilio === "busy") return `${callee} was busy. Want me to try again later?`;
  if (last.twilio === "no-answer") return `${callee} didn't answer.`;
  if (last.twilio === "failed" || last.twilio === "canceled")
    return `The call to ${callee} didn't go through.`;
  if (!last.over)
    return `The call to ${callee} is taking too long to finish; check the page for the transcript.`;
  return last.outcome
    ? `I called ${callee}. ${last.outcome}`
    : `I called ${callee}, but the call ended before I could get an answer.`;
}

/** Who the call was to, as the row names them: only to the row's own user. */
async function readCallee(callId: string, clientId: string): Promise<string> {
  const call = await readCall(stepEnvContext(), callId);
  return call?.client_id === clientId ? call.callee : "them";
}
