// @vitest-environment jsdom
// The orb's behaviour (ui/use-orb.ts): one press goes live, the next goes quiet with
// disconnect() (never end(), so the next press resumes the same session); the first press
// waits for the location answer; Space does the same except while typing or on a button;
// inbox notices are played when off and handed to the live agent (POST /api/say) when
// live; and the agent's `stop` tool cuts it off.

import { act, fireEvent, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { installFetchRoutes } from "./test-fetch.ts";
import { fakeSession } from "./test-ui-session.ts";
import { useOrb } from "./ui/use-orb.ts";

vi.mock(import("@alexkroman1/aai-ui"), async (original) => ({
  ...(await original()),
  ...(await import("./test-ui-session.ts")).sessionHooks,
}));

// The chimes are created when ui/sounds.ts loads, so Audio is faked before that.
const chimes = vi.hoisted(() => {
  const played: string[] = [];
  vi.stubGlobal(
    "Audio",
    class {
      preload = "";
      volume = 1;
      currentTime = 0;
      readonly src: string;
      constructor(src: string) {
        this.src = src;
      }
      play() {
        played.push(this.src.includes("start") ? "start" : "stop");
        return Promise.resolve();
      }
    },
  );
  return played;
});

/** Geolocation that answers when told; permission as given. */
function stubLocation(state: PermissionState) {
  const answers: (() => void)[] = [];
  vi.stubGlobal("navigator", {
    permissions: { query: () => Promise.resolve({ state }) },
    geolocation: {
      getCurrentPosition: (ok: (p: { coords: { latitude: number; longitude: number } }) => void) =>
        answers.push(() => ok({ coords: { latitude: 1, longitude: 2 } })),
    },
  });
  return answers;
}

const SAY = "POST http://localhost:3000/api/say";

beforeEach(() => {
  fakeSession.reset();
  chimes.length = 0;
  stubLocation("denied");
});

describe("pressing the orb", () => {
  test("off, a press starts the session with the start chime, after silencing a notice", async () => {
    const { result } = renderHook(() => useOrb());
    expect(result.current).toMatchObject({ state: "off", live: false });
    await act(() => result.current.toggle());
    expect(fakeSession.stopPlayback).toHaveBeenCalled();
    expect(chimes).toEqual(["start"]);
    expect(fakeSession.current.start).toHaveBeenCalledOnce();
    expect(fakeSession.current.toggle).not.toHaveBeenCalled();
  });

  test("after the first time, a press resumes the same session rather than a new one", async () => {
    fakeSession.set({ started: true });
    const { result } = renderHook(() => useOrb());
    await act(() => result.current.toggle());
    expect(fakeSession.current.toggle).toHaveBeenCalledOnce();
    expect(fakeSession.current.start).not.toHaveBeenCalled();
  });

  test("live, a press disconnects (never ends) with the stop chime", async () => {
    fakeSession.set({ started: true, running: true, state: "listening" });
    const { result } = renderHook(() => useOrb());
    expect(result.current.live).toBe(true);
    await act(() => result.current.toggle());
    expect(chimes).toEqual(["stop"]);
    expect(fakeSession.current.disconnect).toHaveBeenCalledOnce();
    expect(fakeSession.current.end).not.toHaveBeenCalled();
    expect(fakeSession.current.start).not.toHaveBeenCalled();
  });

  test("the first press waits for the location answer, so the connect carries it", async () => {
    const answers = stubLocation("prompt");
    const { result } = renderHook(() => useOrb());
    let pressed: Promise<void> = Promise.resolve();
    act(() => {
      pressed = result.current.toggle();
    });
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(answers).toHaveLength(1);
    expect(fakeSession.current.start).not.toHaveBeenCalled();
    answers[0]?.();
    await act(() => pressed);
    expect(fakeSession.current.start).toHaveBeenCalledOnce();
  });
});

describe("what the orb shows", () => {
  test.each([
    [{ running: false, state: "disconnected" }, "off"],
    [{ running: true, state: "connecting" }, "connecting"],
    [{ running: true, state: "disconnected" }, "connecting"],
    [{ running: true, state: "ready" }, "listening"],
    [{ running: true, state: "listening" }, "listening"],
    [{ running: true, state: "thinking" }, "thinking"],
    [{ running: true, state: "speaking" }, "speaking"],
    [{ running: true, state: "error" }, "error"],
  ] as const)("%o shows %s", (snapshot, shown) => {
    fakeSession.set(snapshot);
    const { result } = renderHook(() => useOrb());
    expect(result.current.state).toBe(shown);
  });

  test("a failure that ended the session shows as an error until the next press", () => {
    const error = { code: "connection", message: "unreachable", fatal: true } as const;
    fakeSession.set({ running: false, state: "disconnected", error });
    const { result } = renderHook(() => useOrb());
    expect(result.current.state).toBe("error");
    // While live, a recoverable error doesn't paint the orb red.
    act(() => fakeSession.set({ running: true, state: "listening" }));
    expect(result.current.state).toBe("listening");
  });
});

describe("Space", () => {
  test("toggles like the orb, and keeps the page from scrolling", async () => {
    renderHook(() => useOrb());
    const notCancelled = fireEvent.keyDown(document.body, { code: "Space" });
    expect(notCancelled).toBe(false);
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(fakeSession.current.start).toHaveBeenCalledOnce();
  });

  test("is ignored when held, while typing, on a button (its own Space) or for other keys", async () => {
    renderHook(() => useOrb());
    const input = document.body.appendChild(document.createElement("input"));
    const button = document.body.appendChild(document.createElement("button"));
    fireEvent.keyDown(document.body, { code: "Space", repeat: true });
    fireEvent.keyDown(input, { code: "Space" });
    fireEvent.keyDown(button, { code: "Space" });
    fireEvent.keyDown(document.body, { code: "Enter" });
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(fakeSession.current.start).not.toHaveBeenCalled();
    expect(fakeSession.stopPlayback).not.toHaveBeenCalled();
    input.remove();
    button.remove();
  });
});

describe("the agent's stop tool", () => {
  test("live: cuts the reply, plays the stop chime and goes quiet", () => {
    fakeSession.set({ started: true, running: true, state: "speaking" });
    renderHook(() => useOrb());
    act(() => fakeSession.events.get("stop")?.({}));
    expect(fakeSession.stopPlayback).toHaveBeenCalled();
    expect(fakeSession.current.cancel).toHaveBeenCalled();
    expect(fakeSession.current.disconnect).toHaveBeenCalled();
    expect(chimes).toEqual(["stop"]);
  });

  test("already off: still silences and disconnects, without a chime", () => {
    renderHook(() => useOrb());
    act(() => fakeSession.events.get("stop")?.({}));
    expect(fakeSession.current.disconnect).toHaveBeenCalled();
    expect(chimes).toEqual([]);
  });
});

describe("inbox notices", () => {
  const notice = (data?: Record<string, unknown>) => ({
    id: "run-1",
    event: "reminder",
    pcm: new Uint8Array(),
    ...(data ? { data } : {}),
  });

  test("off: played aloud, never held back, never sent to a session", () => {
    const net = installFetchRoutes({});
    renderHook(() => useOrb());
    expect(fakeSession.inbox?.play).toBe(true);
    expect(fakeSession.inbox?.busy?.()).toBe(false);
    fakeSession.inbox?.onNotice?.(notice({ said: "Call mum" }));
    expect(net.hits).toEqual([]);
  });

  test("live: held back only while the agent is mid-reply", () => {
    fakeSession.set({ running: true, state: "listening" });
    const { rerender } = renderHook(() => useOrb());
    expect(fakeSession.inbox?.play).toBe(false);
    expect(fakeSession.inbox?.busy?.()).toBe(false);
    for (const state of ["speaking", "thinking", "connecting"]) {
      act(() => fakeSession.set({ state }));
      rerender();
      expect(fakeSession.inbox?.busy?.(), state).toBe(true);
    }
  });

  test("live: what the notice said is handed to this session to say", async () => {
    const net = installFetchRoutes({ [SAY]: { body: { said: true } } });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    fakeSession.set({ running: true, state: "listening" });
    renderHook(() => useOrb());
    fakeSession.inbox?.onNotice?.(notice({ said: "Time to call mum" }));
    await vi.waitFor(() => expect(net.hits).toHaveLength(1));
    expect(net.hits[0]?.json).toEqual({ sessionId: "sess-1", text: "Time to call mum" });
    await new Promise((r) => setTimeout(r, 0));
    expect(warn).not.toHaveBeenCalled();
  });

  test("live: a notice the session didn't say, or couldn't be reached for, is logged", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    installFetchRoutes({ [SAY]: { body: { said: false } } });
    fakeSession.set({ running: true, state: "listening" });
    renderHook(() => useOrb());
    fakeSession.inbox?.onNotice?.(notice({ said: "hello" }));
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith("notice not said in the live session", "run-1"),
    );

    installFetchRoutes({ [SAY]: { status: 500, body: { error: "gone" } } });
    fakeSession.inbox?.onNotice?.(notice({ said: "hello" }));
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(2));
    expect(String(warn.mock.calls[1]?.[1])).toContain("gone");
  });

  test("live: nothing is sent without a session id or without words to say", () => {
    const net = installFetchRoutes({});
    fakeSession.set({ running: true, state: "listening" });
    const { rerender } = renderHook(() => useOrb());
    fakeSession.inbox?.onNotice?.(notice());
    fakeSession.inbox?.onNotice?.(notice({ said: 42 }));
    fakeSession.inbox?.onNotice?.(notice({ said: "   " }));
    fakeSession.sessionId = undefined;
    rerender();
    fakeSession.inbox?.onNotice?.(notice({ said: "hi" }));
    expect(net.hits).toEqual([]);
  });
});
