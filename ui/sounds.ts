/// <reference types="vite/client" />
// The orb's start and stop chimes: Blurt's "Orchestra" sound pack (Yamaha DX7 ROM1A,
// rom1a-6), converted to MP3. Played on the press itself, so the browser's autoplay rule
// (a user gesture) is satisfied, and preloaded so the first press isn't silent.
import startUrl from "./sounds/orb-start.mp3";
import stopUrl from "./sounds/orb-stop.mp3";

// iOS Safari switches the page's audio session between "playback" and "play-and-record"
// whenever the mic opens or closes, and the switch reconfigures the output mid-sound: the
// start chime is cut by the mic opening right after it, the stop chime by the mic closing,
// and both click. Pinning the session to play-and-record up front (Audio Session API,
// Safari 17+; a no-op elsewhere) leaves nothing to switch, for the chimes and TTS alike.
const audioSession = (globalThis.navigator as { audioSession?: { type: string } } | undefined)
  ?.audioSession;
if (audioSession) audioSession.type = "play-and-record";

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
