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

  // Reminders and finished jobs (calendar answers, research) arrive on the inbox. Off:
  // played aloud. LIVE: handed to the live agent (POST /api/say), which says it in the
  // conversation and remembers it. Held back while the agent is mid-reply, and while an
  // earlier notice is still playing: the inbox player starts each notice the moment it
  // lands, so two jobs finishing together would talk over each other. Busy sends the
  // second back to the server, which offers it again a few seconds later. (Live needs no
  // such guard: the agent queues each `say` behind the one before.)
  const sessionId = useSessionId();
  const playingUntil = useRef(0);
  const inbox = useInbox({
    busy: () =>
      Date.now() < playingUntil.current ||
      (session.running &&
        (session.state === "speaking" ||
          session.state === "thinking" ||
          session.state === "connecting")),
    play: !session.running,
    onNotice: (notice) => {
      if (!session.running) {
        playingUntil.current =
          Math.max(Date.now(), playingUntil.current) + noticeMs(notice.pcm.byteLength);
      }
      const said = notice.data?.said;
      if (!(session.running && sessionId) || typeof said !== "string" || !said.trim()) return;
      void routeFetch<{ said: boolean }>("POST", "/say", { sessionId, text: said })
        .then((r) => {
          if (!r.said) console.warn("notice not said in the live session", notice.id);
        })
        .catch((err: unknown) => console.warn("notice not said in the live session", err));
    },
  });
  const { stopPlayback: stopInbox } = inbox;
  const stopPlayback = useCallback(() => {
    stopInbox();
    playingUntil.current = 0;
  }, [stopInbox]);

  const toggle = useCallback(async () => {
    if (session.running) {
      playStop();
      session.disconnect();
      return;
    }
    stopPlayback();
    playStart();
    // First time: the browser asks to share location, and this connect waits for the
    // answer so it already carries it (ui/location.ts). Later: no wait.
    await here.request();
    if (session.started) session.toggle();
    else session.start();
  }, [session, stopPlayback]);

  // The agent's `stop` tool ("stop", "never mind"): cut it off and go quiet.
  useEvent("stop", () => {
    stopPlayback();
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

/** How long a notice's audio plays: PCM16 mono at the inbox's 16 kHz, plus a beat. */
function noticeMs(bytes: number): number {
  return bytes === 0 ? 0 : (bytes / 2 / 16_000) * 1000 + 500;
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
