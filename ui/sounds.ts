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

// Pinning the category isn't the whole story: opening the session still reconfigures iOS
// output (its 24 kHz AudioContext moves the hardware off 48 kHz, and the echo-cancelled mic
// switches to the voice-processing unit), and so does closing it. A chime playing across
// either change clicks, so neither chime overlaps one: the start chime finishes before the
// session opens, and the stop chime waits for the closed session's output to settle.
//
// Both waits are timers, not the media `ended` event: WebKit carries the press's user
// gesture through a setTimeout of up to a second, which the AudioContext (start) and the
// chime's own play() (stop) both still need on iOS.

/** How long the start chime runs (orb-start.mp3 is 0.24 s), so the session opens after. */
export const START_CHIME_MS = 250;
/** How long iOS takes to reconfigure output after the session closes. */
export const STOP_SETTLE_MS = 300;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Play the start chime; resolves once it has finished, when the session may open. */
export function playStart(): Promise<void> {
  play(start);
  return wait(START_CHIME_MS);
}

/** Play the stop chime once the just-closed session's output has settled. Call it AFTER
 * disconnecting, from the press itself. */
export function playStop(): Promise<void> {
  return wait(STOP_SETTLE_MS).then(() => play(stop));
}
