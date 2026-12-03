import { routeFetch, useEvent, useInbox, useSession, useSessionId } from "@alexkroman1/aai-ui";
import { useCallback, useEffect, useRef } from "react";
import { here } from "./location.ts";
import { isTyping } from "./sheet.ts";
import { playStart, playStop } from "./sounds.ts";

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

  // Reminders and finished jobs (calendar answers, research, a call's outcome) are
  // queued for the live agent to tell, in its own words (agent notices.ts). Nothing plays
  // while the orb is off: what was queued meanwhile is told once it's next turned on. While
  // it's live, a notice arriving on the inbox is the cue to tell it now (POST
  // /api/announce); the agent queues it behind any reply in flight, so two never overlap.
  const sessionId = useSessionId();
  const announce = useCallback((id: string) => {
    void routeFetch<{ told: number }>("POST", "/announce", { sessionId: id }).catch(
      (err: unknown) => console.warn("notices not handed to the live session", err),
    );
  }, []);
  useInbox({
    busy: () => false,
    play: false,
    onNotice: () => {
      if (session.running && sessionId) announce(sessionId);
    },
  });
  // Once per connect, as soon as the session is up: what was queued while it was off.
  const up = live && session.state !== "connecting" && session.state !== "disconnected";
  const told = useRef(false);
  useEffect(() => {
    if (!live) told.current = false;
    else if (up && sessionId && !told.current) {
      told.current = true;
      announce(sessionId);
    }
  }, [live, up, sessionId, announce]);

  const toggle = useCallback(async () => {
    if (session.running) {
      playStop();
      session.disconnect();
      return;
    }
    playStart();
    // First time: the browser asks to share location, and this connect waits for the
    // answer so it already carries it (ui/location.ts). Later: no wait.
    await here.request();
    if (session.started) session.toggle();
    else session.start();
  }, [session]);

  // The agent's `stop` tool ("stop", "never mind"): cut it off and go quiet.
  useEvent("stop", () => {
    session.cancel();
    if (session.running) playStop();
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
