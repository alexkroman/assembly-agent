import {
  routeFetch,
  type TapToTalkLook,
  useEvent,
  useInbox,
  useSession,
  useSessionId,
  useTapToTalk,
} from "@alexkroman1/aai-ui";
import { useCallback, useEffect, useRef } from "react";
import { here } from "./location.ts";
import { isTyping } from "./sheet.ts";
import { playStart, playStop } from "./sounds.ts";

const LOOKS = ["off", "connecting", "listening", "thinking", "speaking", "error"] as const;

/** What the orb shows: the SDK's tap-to-talk look, each with its own style in orb.tsx. */
export type OrbState = (typeof LOOKS)[number];

/** A look the SDK adds later has no style here yet: it shows as off. */
const orbState = (look: TapToTalkLook): OrbState =>
  (LOOKS as readonly string[]).includes(look) ? (look as OrbState) : "off";

/**
 * Live or off, nothing in between: one press opens a realtime conversation with the
 * mic on, and it stays open until the next press. The SDK's `useTapToTalk` is the press:
 * off is `disconnect()`, never `end()`, so the next press RESUMES the same session (and a
 * new session still starts from the same conversation: the server signs every connect in
 * as this user, server.mjs, and the agent keys their history and memory files by that
 * id, context.ts). A live call ends only on a press.
 *
 * What is the orb's own: the chimes, played on the press itself so the browser's
 * autoplay rule is met, and the queued notices handed to the live agent.
 */
export function useOrb() {
  const session = useSession();
  const tap = useTapToTalk({
    // Space is the orb's own handler below, so a key press chimes like a click does.
    key: false,
    // First time: the browser asks to share location, and this connect waits for the
    // answer so it already carries it (ui/location.ts). Later: no wait.
    beforeConnect: here.request,
    // iOS Safari would cut the start chime when the mic opening switches the audio session.
    pinAudioSession: true,
  });
  const { live } = tap;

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
  const up = tap.phase === "active";
  const told = useRef(false);
  useEffect(() => {
    if (!up) told.current = false;
    else if (sessionId && !told.current) {
      told.current = true;
      announce(sessionId);
    }
  }, [up, sessionId, announce]);

  const { toggle: tapToggle, hangUp } = tap;
  const toggle = useCallback(() => {
    (live ? playStop : playStart)();
    tapToggle();
  }, [live, tapToggle]);

  // The agent's `stop` tool ("stop", "never mind"): cut it off and go quiet.
  useEvent("stop", () => {
    session.cancel();
    if (live) playStop();
    hangUp();
  });

  // Space toggles too, like the orb.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== "Space" || e.repeat || isTyping(e.target)) return;
      if ((e.target as HTMLElement | null)?.closest("button")) return; // the button's own Space
      e.preventDefault();
      toggle();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggle]);

  return { state: orbState(tap.look), live, toggle };
}
