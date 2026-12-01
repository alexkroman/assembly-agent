import { useEvent, useInbox, useSession } from "@alexkroman1/aai-ui";
import { useCallback, useEffect } from "react";
import { locationBeforeLive } from "./location.ts";
import { isTyping } from "./sheet.ts";

/** What the orb shows. */
export type OrbState = "off" | "connecting" | "listening" | "thinking" | "speaking" | "error";

/**
 * Live or off, nothing in between: one press opens a realtime conversation with the
 * mic on, and it stays open until the next press. There is no idle hang-up.
 *
 * Off is `disconnect()`, never `end()`: the browser keeps the session id, so the next
 * press RESUMES the same session. A new session still starts from the same conversation:
 * the server signs every connect in as this user (server.mjs), and the agent keys their
 * history and memory files by that id (context.ts).
 */
export function useOrb() {
  const session = useSession();
  const live = session.running;

  // Reminders and finished research jobs arrive here after a session ends, and play
  // aloud. Busy (held back for later) while live, so they never talk over a reply.
  const inbox = useInbox();
  const { stopPlayback } = inbox;

  const toggle = useCallback(async () => {
    if (session.running) {
      session.disconnect();
      return;
    }
    stopPlayback();
    // First time: the browser asks to share location, and this connect waits for the
    // answer so it already carries it (ui/location.ts). Later: no wait.
    await locationBeforeLive();
    if (session.started) session.toggle();
    else session.start();
  }, [session, stopPlayback]);

  // The agent's `stop` tool ("stop", "never mind"): cut it off and go quiet.
  useEvent("stop", () => {
    stopPlayback();
    session.cancel();
    session.disconnect();
  });

  // Space toggles too, like the orb.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== "Space" || e.repeat || isTyping(e.target)) return;
      if ((e.target as HTMLElement | null)?.closest("button")) return; // the button's own Space
      e.preventDefault();
      void toggle();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggle]);

  return { state: orbState(live, session.state, session.error != null), live, toggle };
}

function orbState(
  live: boolean,
  state: ReturnType<typeof useSession>["state"],
  failed: boolean,
): OrbState {
  if (state === "error" || (!live && failed)) return "error";
  if (!live) return "off";
  if (state === "connecting" || state === "disconnected") return "connecting";
  if (state === "speaking") return "speaking";
  if (state === "thinking") return "thinking";
  return "listening";
}
