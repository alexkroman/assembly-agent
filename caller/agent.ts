import { agent } from "@alexkroman1/aai";
import { assemblyAITts } from "@alexkroman1/aai/tts";
import {
  appendTurn,
  callGreeting,
  claimCall,
  finishCall,
  forgetSession,
  markAnswered,
  newOwnerUpdates,
  taskInstructions,
  unreportedOutcome,
} from "./call.ts";

// The agent that makes the household's phone calls. The speaker (../agent) drafts a call,
// the household approves it out loud, and the speaker's `call` workflow asks Twilio to dial
// and stream the answered call here, to `WS /phone`. Its own project, apart from the
// speaker, because this server is reachable from the internet through a tunnel (make
// caller): nothing of the household's (profile, memories, the /api the page edits) lives
// here, and any session that isn't an approved call is refused before a word is said.
// A lost turn never stops the call, but it should leave a trace.
const logLost = (err: unknown) => console.warn("caller: transcript append failed", err);

export default agent({
  name: "Home Speaker Caller",
  listing: "Places phone calls a user approved, on their behalf",
  // Spoken the moment the call connects: silence on an outbound call reads as a dead
  // line (the first live call sat waiting for the callee to speak). The disclosure comes
  // first, then a pause for them to say they have a moment; the purpose follows in the
  // first reply. sessionContext replaces it per call with the owner's name (callGreeting);
  // this is what a call whose task can't name one says.
  greeting: callGreeting(""),
  tts: assemblyAITts({ voice: "aai-jane" }),
  telephony: ["twilio"],
  // Only its own tools (ask_owner, report_outcome, hang_up): no search, no texting, no
  // memory. A call does one thing.
  builtinTools: [],
  requiredEnv: ["SUPABASE_URL", "SUPABASE_SECRET_KEY"],
  async sessionContext({ sessionId, call, env, signal }) {
    const callId = call?.parameters.call;
    if (!(call && callId)) return { refuse: "not a placed call" };
    try {
      const task = await claimCall({ env, signal }, callId, sessionId);
      if (!task) return { refuse: "no approved call with that id" };
      return { instructions: taskInstructions(task), greeting: callGreeting(task.owner_name) };
    } catch {
      // In doubt, refuse: a session that can't be tied to an approved call must not talk.
      return { refuse: "could not load the call" };
    }
  },
  // The transcript, turn by turn as it is said, so a dropped call still has one.
  events: {
    "userTranscript.committed": (e, ctx) => {
      appendTurn(ctx, ctx.sessionId, "them", e.text).catch(logLost);
      // A live update from the person we're calling for ("tell them four works"): relay
      // each new one on the call, once, and it stays in the history for the model.
      newOwnerUpdates(ctx, ctx.sessionId)
        .then(async ({ owner, updates, release }) => {
          if (updates.length === 0) return;
          // Said NOW, cutting the reply in flight (written before the update existed), and
          // not interruptible. A queued line is dropped by the callee's next turn; one that
          // still doesn't play gives its claim back, so the next turn relays it again.
          const line = updates.map((u) => `Quick update from ${owner}: ${u}`).join(" ");
          const how = await ctx.speech.say(line, { interrupt: true, interruptible: false }).done;
          if (how !== "played") {
            console.warn(`caller: owner update ${how}; will retry next turn`);
            await release();
          } else markAnswered(ctx.sessionId);
        })
        .catch(logLost);
    },
    "agentTranscript.committed": (e, ctx) => {
      if (!e.recovery) appendTurn(ctx, ctx.sessionId, "assistant", e.text).catch(logLost);
    },
  },
  onSessionEnd: async ({ sessionId, env }) => {
    // They hung up first, mid-question: say what was left open instead of nothing.
    const outcome = unreportedOutcome(sessionId);
    forgetSession(sessionId);
    await finishCall({ env }, sessionId, {
      status: "ended",
      ended_at: new Date().toISOString(),
      ...(outcome ? { outcome } : {}),
    });
  },
});
