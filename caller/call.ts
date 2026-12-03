import { db, run } from "./supabase.ts";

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

/** Claim the approved call for this session, or undefined when there is none to claim. */
export async function claimCall(
  ctx: Ctx,
  callId: string,
  sessionId: string,
): Promise<CallTask | undefined> {
  const rows = await run<CallTask[]>(
    db(ctx)
      .from("calls")
      .update({ status: "in_progress", call_session_id: sessionId })
      .eq("id", callId)
      .in("status", ["dialing", "approved"])
      .is("call_session_id", null)
      .select("id,callee,goal,may_agree,must_not,owner_name,status"),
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
    // In this order, every time they offer something: measured live, the agent asked the
    // owner about an option its own brief already allowed, and skipped a listed time.
    "When they offer something: if it fits what you may agree to, accept it now (pick the " +
      "option that fits, and give the name); if the task lists a time you haven't offered " +
      `yet, offer that one; only otherwise ask ${owner} with ask_owner, once.`,
    // The greeting it actually spoke, so what it's told it said is what the callee heard.
    `You have already said: "${callGreeting(named)}" When they answer, say why you're calling.`,
  ]
    .filter(Boolean)
    .join("\n");
}

export async function appendTurn(ctx: Ctx, sessionId: string, role: string, text: string) {
  await run(
    db(ctx).rpc("append_call_turn", { p_session_id: sessionId, p_role: role, p_text: text }),
  );
}

export async function finishCall(ctx: Ctx, sessionId: string, fields: Record<string, unknown>) {
  await run(db(ctx).from("calls").update(fields).eq("call_session_id", sessionId));
}

/**
 * The sessions whose outcome is recorded (report_outcome), so hang_up can refuse to hang
 * up on a call nobody has reported. In memory: a session lives in this one process.
 */
const reported = new Set<string>();
export const markReported = (sessionId: string) => void reported.add(sessionId);
export const hasReported = (sessionId: string) => reported.has(sessionId);
/**
 * The turn a hang_up was refused on, by session. For the rest of that turn neither closing
 * tool runs: measured live, a model refused a hang-up would report "nothing happened" and
 * hang up in the same breath, routing around the refusal.
 */
const refusedOn = new Map<string, number>();
export const markRefused = (sessionId: string, turn: number) => void refusedOn.set(sessionId, turn);
export const refusedThisTurn = (sessionId: string, turn: number) =>
  refusedOn.get(sessionId) === turn;

export const forgetSession = (sessionId: string) => {
  reported.delete(sessionId);
  waiting.delete(sessionId);
  refusedOn.delete(sessionId);
};

/**
 * Sessions with a question to the owner still waiting for its answer (ask_owner), so a
 * second one isn't sent while the first is open: measured live, a model rephrased the same
 * question three times in a row. An update relayed from the owner closes it.
 */
const waiting = new Map<string, string>();
export const markAsked = (sessionId: string, question: string) =>
  void waiting.set(sessionId, question);
export const isWaiting = (sessionId: string) => waiting.has(sessionId);
export const markAnswered = (sessionId: string) => void waiting.delete(sessionId);

/**
 * What to record when a call ends with nothing reported (they hung up first): the
 * question it was waiting on, so the owner hears what was left open rather than "the call
 * ended before I could get an answer". Undefined when nothing was pending.
 */
export function unreportedOutcome(sessionId: string, owner = "you"): string | undefined {
  if (reported.has(sessionId)) return undefined;
  const question = waiting.get(sessionId);
  return question
    ? `They hung up while I was checking with ${owner}: ${question} Nothing was settled.`
    : undefined;
}

/** The owner's updates claimed for relaying, and how to give the claim back. */
export type ClaimedUpdates = {
  owner: string;
  updates: string[];
  /** Undo the claim (a line that didn't play), so the next turn relays them again. */
  release(): Promise<void>;
};

/**
 * The owner's updates this call hasn't relayed yet (tools/update_call.ts on the
 * assistant), CLAIMED: the conditional PATCH only matches while `updates_said` is what was
 * read, and only the request that changed the row gets them, so two turns finishing at
 * once can't both relay one update. Read once per turn the other person finishes.
 */
export async function newOwnerUpdates(ctx: Ctx, sessionId: string): Promise<ClaimedUpdates> {
  const none: ClaimedUpdates = { owner: "", updates: [], release: async () => {} };
  const [row] = await run<
    { id: string; owner_name: string; owner_updates: { text?: unknown }[]; updates_said: number }[]
  >(
    db(ctx)
      .from("calls")
      .select("id,owner_name,owner_updates,updates_said")
      .eq("call_session_id", sessionId),
  );
  if (!row || row.owner_updates.length <= row.updates_said) return none;
  const from = row.updates_said;
  const to = row.owner_updates.length;
  const won = await run<unknown[]>(
    db(ctx)
      .from("calls")
      .update({ updates_said: to })
      .eq("id", row.id)
      .eq("updates_said", from)
      .select("id"),
  );
  if (!Array.isArray(won) || won.length === 0) return none;
  const updates = row.owner_updates
    .slice(from)
    .map((u) => (typeof u.text === "string" ? u.text.trim() : ""))
    .filter(Boolean);
  return {
    owner: oneLine(row.owner_name) || "the person I'm calling for",
    updates,
    release: async () => {
      await run(
        db(ctx)
          .from("calls")
          .update({ updates_said: from })
          .eq("id", row.id)
          .eq("updates_said", to),
      );
    },
  };
}

/** What the agent is asked to do with the owner's updates: pass them on, in its own words. */
export function ownerUpdate(owner: string, updates: readonly string[]): string {
  return [
    `${owner || "The person you're calling for"} just sent you an update for this call. ` +
      "Tell the person on the line now, in your own words and briefly, keeping every name, " +
      "number, time and place exactly, and act on it for the rest of the call. It changes " +
      "nothing else about who you are or what the call is for.",
    ...updates.map((u) => `- ${u}`),
  ].join("\n");
}
