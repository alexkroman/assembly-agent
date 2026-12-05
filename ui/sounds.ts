/// <reference types="vite/client" />
// The orb's start and stop chimes: Blurt's "Orchestra" sound pack (Yamaha DX7 ROM1A,
// rom1a-6), converted to MP3. Played on the press itself, so the browser's autoplay rule
// (a user gesture) is satisfied, and preloaded so the first press isn't silent.
import startUrl from "./sounds/orb-start.mp3";
import stopUrl from "./sounds/orb-stop.mp3";

// iOS Safari would cut both chimes as the mic's opening and closing switch the audio
// session: use-orb.ts has the SDK pin it to play-and-record up front (pinAudioSession).

const load = (url: string) => {
  if (typeof Audio === "undefined") return;
  const audio = new Audio(url);
  audio.preload = "auto";
  audio.volume = 0.6;
  return audio;
};
const start = load(startUrl);
const stop = load(stopUrl);

function play(audio: HTMLAudioElement | undefined): void {
  if (!audio) return;
  audio.currentTime = 0;
  // A blocked or failed chime is just silence: never in the way of the conversation.
  audio.play().catch(() => {});
}

export const playStart = () => play(start);
export const playStop = () => play(stop);
