import { endSession, tool, toolFailure } from "@alexkroman1/aai";
import { hasReported, markRefused, refusedThisTurn } from "../call.ts";

// Hang up. The session ends once this reply has been SPOKEN, so the goodbye is heard, and
// ending a phone session closes Twilio's stream, which ends the call (<Connect><Stream>
// with nothing after it). onSessionEnd (agent.ts) then marks the call ended. Refused until
// report_outcome has recorded how it went: a hang-up with nothing reported leaves the
// person we called for with "the call ended before I could get an answer".
const STILL_ON =
  "Not now: you were just told the call is still on. Answer them and keep going; " +
  "close the call on a later turn, once it is settled or clearly can't be.";

export default tool({
  description:
    "Hang up the phone, ending the whole call for good (not just your reply), ONLY when " +
    "it is over: the goal is confirmed in their words or clearly " +
    "can't happen, and report_outcome has recorded it. Never on your first reply to a " +
    "person, never while they're talking or you've just answered or asked something. Say " +
    "goodbye in the same reply. At voicemail or a menu you can't get through: " +
    "report_outcome, then this, with no message. Also when they ask you to stop calling.",
  execute(_args, ctx) {
    if (refusedThisTurn(ctx.sessionId, ctx.turn)) return toolFailure(STILL_ON);
    if (!hasReported(ctx.sessionId)) {
      markRefused(ctx.sessionId, ctx.turn);
      return toolFailure(
        "Not hung up: nothing is reported yet, so the call is still on. Keep talking with " +
          "them; once the goal is settled or clearly can't be, call report_outcome, then say " +
          "goodbye and call hang_up.",
      );
    }
    endSession(ctx);
    return { ending: true };
  },
});
