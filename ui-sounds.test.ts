// @vitest-environment jsdom
// The orb's chimes (ui/sounds.ts): both preloaded at a gentle volume so the first press
// isn't silent, rewound on every press so a quick double press plays again, and a play
// the browser blocks is silence, never an error in the way of the conversation.
import { expect, test, vi } from "vitest";

class FakeAudio {
  static made: FakeAudio[] = [];
  preload = "";
  volume = 1;
  currentTime = 0;
  plays = 0;
  answer: Promise<void> = Promise.resolve();
  readonly src: string;
  constructor(src: string) {
    this.src = src;
    FakeAudio.made.push(this);
  }
  play(): Promise<void> {
    this.plays++;
    return this.answer;
  }
}

async function load() {
  FakeAudio.made = [];
  vi.resetModules();
  return import("./ui/sounds.ts");
}

test("both chimes are preloaded at volume 0.6 when the page loads", async () => {
  vi.stubGlobal("Audio", FakeAudio);
  await load();
  expect(FakeAudio.made.map((a) => [a.src.split("/").pop(), a.preload, a.volume])).toEqual([
    ["orb-start.mp3", "auto", 0.6],
    ["orb-stop.mp3", "auto", 0.6],
  ]);
});

test("each press plays its own chime from the start", async () => {
  vi.stubGlobal("Audio", FakeAudio);
  const sounds = await load();
  const [start, stop] = FakeAudio.made;
  if (!(start && stop)) throw new Error("chimes not loaded");
  start.currentTime = 1.2;
  sounds.playStart();
  expect([start.plays, start.currentTime, stop.plays]).toEqual([1, 0, 0]);
  sounds.playStop();
  expect(stop.plays).toBe(1);
});

test("a chime the browser refuses to play is swallowed", async () => {
  vi.stubGlobal("Audio", FakeAudio);
  const sounds = await load();
  const start = FakeAudio.made[0];
  if (!start) throw new Error("chime not loaded");
  start.answer = Promise.reject(new DOMException("autoplay", "NotAllowedError"));
  sounds.playStart();
  // An uncaught rejection would fail this run (Vitest reports unhandled rejections).
  await new Promise((r) => setTimeout(r, 0));
  expect(start.plays).toBe(1);
});

test("with no Audio at all (a headless render) pressing is silent", async () => {
  vi.stubGlobal("Audio", undefined);
  const sounds = await load();
  expect(FakeAudio.made).toEqual([]);
  expect(() => {
    sounds.playStart();
    sounds.playStop();
  }).not.toThrow();
});

test("on iOS Safari the audio session is pinned to play-and-record when the page loads", async () => {
  vi.stubGlobal("Audio", FakeAudio);
  const audioSession = { type: "auto" };
  vi.stubGlobal("navigator", { audioSession });
  await load();
  expect(audioSession.type).toBe("play-and-record");
});
