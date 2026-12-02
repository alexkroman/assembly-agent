import { rest } from "./supabase.ts";

// The call this session is: the speaker's approved row (agent/calls.ts), found by the id
// Twilio carries as the stream's <Parameter name="call">. A session with no such call is
// refused before a word is said — this server is on the public internet through the
// tunnel, and only a call the household approved may use it.

type Ctx = { env: Readonly<Partial<Record<string, string>>>; signal?: AbortSignal };

export type CallTask = {
  id: string;
  callee: string;
  goal: string;
  may_agree: string;
  must_not: string;
  owner_name: string;
  status: string;
};

const enc = encodeURIComponent;

/** Claim the approved call for this session, or undefined when there is none to claim. */
export async function claimCall(
  ctx: Ctx,
  callId: string,
  sessionId: string,
): Promise<CallTask | undefined> {
  const rows = await rest<CallTask[]>(
    ctx,
    `/calls?id=eq.${enc(callId)}&status=in.(dialing,approved)&call_session_id=is.null` +
      "&select=id,callee,goal,may_agree,must_not,owner_name,status",
    {
      method: "PATCH",
      body: { status: "in_progress", call_session_id: sessionId },
      prefer: "return=representation",
    },
  );
  return rows[0];
}

/** The call's first words: the AI disclosure, for whom, and a pause for them to answer. */
export function callGreeting(owner: string): string {
  return `Hi, this is an AI assistant calling on behalf of ${owner.trim() || "a customer"}. Do you have a moment?`;
}

// One line each: a field is the household's words, and a newline in one would start a
// line of its own in the prompt (a heading, a rule) that nobody wrote.
const oneLine = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

/** The task, as the model is told it for this call. */
export function taskInstructions(task: CallTask): string {
  const named = oneLine(task.owner_name);
  const owner = named || "the person you work for";
  const mayAgree = oneLine(task.may_agree);
  const mustNot = oneLine(task.must_not);
  return [
    "## This call",
    `You are calling ${oneLine(task.callee)} on behalf of ${owner}.`,
    `The goal: ${oneLine(task.goal)}`,
    mayAgree
      ? `You may agree to, without checking back: ${mayAgree}. Anything else, even if they offer it, you check with ${owner} first.`
      : "",
    mustNot ? `Do not: ${mustNot}` : "",
    // The greeting it actually spoke, so what it's told it said is what the callee heard.
    `You have already said: "${callGreeting(named)}" When they answer, say why you're calling.`,
  ]
    .filter(Boolean)
    .join("\n");
}

export async function appendTurn(ctx: Ctx, sessionId: string, role: string, text: string) {
  await rest(ctx, "/rpc/append_call_turn", {
    method: "POST",
    body: { p_session_id: sessionId, p_role: role, p_text: text },
  });
}

export async function finishCall(ctx: Ctx, sessionId: string, fields: Record<string, unknown>) {
  await rest(ctx, `/calls?call_session_id=eq.${enc(sessionId)}`, { method: "PATCH", body: fields });
}

/**
 * The owner's updates this call hasn't relayed yet (tools/update_call.ts on the
 * assistant), marked relayed. Read once per turn the other person finishes.
 */
export async function newOwnerUpdates(
  ctx: Ctx,
  sessionId: string,
): Promise<{ owner: string; updates: string[] }> {
  const [row] = await rest<
    { id: string; owner_name: string; owner_updates: { text?: unknown }[]; updates_said: number }[]
  >(
    ctx,
    `/calls?call_session_id=eq.${enc(sessionId)}&select=id,owner_name,owner_updates,updates_said`,
  );
  if (!row || row.owner_updates.length <= row.updates_said) return { owner: "", updates: [] };
  const updates = row.owner_updates
    .slice(row.updates_said)
    .map((u) => (typeof u.text === "string" ? u.text.trim() : ""))
    .filter(Boolean);
  await rest(ctx, `/calls?id=eq.${enc(row.id)}&updates_said=eq.${row.updates_said}`, {
    method: "PATCH",
    body: { updates_said: row.owner_updates.length },
  });
  return { owner: oneLine(row.owner_name) || "the person I'm calling for", updates };
}
