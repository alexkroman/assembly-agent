// @vitest-environment jsdom
// The orb's behaviour (ui/use-orb.ts): one press goes live, the next goes quiet with
// disconnect() (never end(), so the next press resumes the same session); the first press
// waits for the location answer; Space does the same except while typing or on a button;
// inbox notices are played when off and handed to the live agent (POST /api/say) when
// live, one at a time (a notice is refused as busy while the last is still playing); and
// the agent's `stop` tool cuts it off.

import { installStubFetchRoutes } from "@alexkroman1/aai/testing/vitest";
import { act, fireEvent, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { fakeNavigator, flush } from "./test-ui-browser.ts";
import { called, ui } from "./test-ui-session.ts";
import { useOrb } from "./ui/use-orb.ts";

vi.mock(import("@alexkroman1/aai-ui"), async (original) => ({
  ...(await original()),
  ...(await import("./test-ui-session.ts")).inboxHook,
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

const SAY = "POST http://localhost:3000/api/say";

beforeEach(() => {
  ui.reset();
  chimes.length = 0;
  fakeNavigator("denied");
});

describe("pressing the orb", () => {
  test("off, a press starts the session with the start chime, after silencing a notice", async () => {
    const { result } = renderHook(() => useOrb(), { wrapper: ui.session.wrapper });
    expect(result.current).toMatchObject({ state: "off", live: false });
    await act(() => result.current.toggle());
    expect(ui.stopPlayback).toHaveBeenCalled();
    expect(chimes).toEqual(["start"]);
    expect(called("start")).toBe(1);
    expect(called("toggle")).toBe(0);
  });

  test("after the first time, a press resumes the same session rather than a new one", async () => {
    ui.session.update({ started: true });
    const { result } = renderHook(() => useOrb(), { wrapper: ui.session.wrapper });
    await act(() => result.current.toggle());
    expect(called("toggle")).toBe(1);
    expect(called("start")).toBe(0);
  });

  test("live, a press disconnects (never ends) with the stop chime", async () => {
    ui.session.update({ started: true, running: true, state: "listening" });
    const { result } = renderHook(() => useOrb(), { wrapper: ui.session.wrapper });
    expect(result.current.live).toBe(true);
    await act(() => result.current.toggle());
    expect(chimes).toEqual(["stop"]);
    expect(called("disconnect")).toBe(1);
    expect(called("end")).toBe(0);
    expect(called("start")).toBe(0);
  });

  test("the first press waits for the location answer, so the connect carries it", async () => {
    const nav = fakeNavigator("prompt");
    const { result } = renderHook(() => useOrb(), { wrapper: ui.session.wrapper });
    let pressed: Promise<void> = Promise.resolve();
    act(() => {
      pressed = result.current.toggle();
    });
    await act(flush);
    expect(nav.asks).toHaveLength(1);
    expect(called("start")).toBe(0);
    nav.pending[0]?.ok(1, 2);
    await act(() => pressed);
    expect(called("start")).toBe(1);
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
    ui.session.update(snapshot);
    const { result } = renderHook(() => useOrb(), { wrapper: ui.session.wrapper });
    expect(result.current.state).toBe(shown);
  });

  test("a failure that ended the session shows as an error until the next press", () => {
    const error = { code: "connection", message: "unreachable", fatal: true } as const;
    ui.session.update({ running: false, state: "disconnected", error });
    const { result } = renderHook(() => useOrb(), { wrapper: ui.session.wrapper });
    expect(result.current.state).toBe("error");
    // While live, a recoverable error doesn't paint the orb red.
    act(() => ui.session.update({ running: true, state: "listening" }));
    expect(result.current.state).toBe("listening");
  });
});

describe("Space", () => {
  test("toggles like the orb, and keeps the page from scrolling", async () => {
    renderHook(() => useOrb(), { wrapper: ui.session.wrapper });
    const notCancelled = fireEvent.keyDown(document.body, { code: "Space" });
    expect(notCancelled).toBe(false);
    await act(flush);
    expect(called("start")).toBe(1);
  });

  test("is ignored when held, while typing, on a button (its own Space) or for other keys", async () => {
    renderHook(() => useOrb(), { wrapper: ui.session.wrapper });
    const input = document.body.appendChild(document.createElement("input"));
    const button = document.body.appendChild(document.createElement("button"));
    fireEvent.keyDown(document.body, { code: "Space", repeat: true });
    fireEvent.keyDown(input, { code: "Space" });
    fireEvent.keyDown(button, { code: "Space" });
    fireEvent.keyDown(document.body, { code: "Enter" });
    await act(flush);
    expect(called("start")).toBe(0);
    expect(ui.stopPlayback).not.toHaveBeenCalled();
    input.remove();
    button.remove();
  });
});

describe("the agent's stop tool", () => {
  test("live: cuts the reply, plays the stop chime and goes quiet", () => {
    ui.session.update({ started: true, running: true, state: "speaking" });
    renderHook(() => useOrb(), { wrapper: ui.session.wrapper });
    act(() => ui.session.update({ customEvents: [{ id: 1, event: "stop", data: {} }] }));
    expect(ui.stopPlayback).toHaveBeenCalled();
    expect(called("cancel")).toBeGreaterThan(0);
    expect(called("disconnect")).toBeGreaterThan(0);
    expect(chimes).toEqual(["stop"]);
  });

  test("already off: still silences and disconnects, without a chime", () => {
    renderHook(() => useOrb(), { wrapper: ui.session.wrapper });
    act(() => ui.session.update({ customEvents: [{ id: 1, event: "stop", data: {} }] }));
    expect(called("disconnect")).toBeGreaterThan(0);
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
    const net = installStubFetchRoutes({});
    renderHook(() => useOrb(), { wrapper: ui.session.wrapper });
    expect(ui.inbox?.play).toBe(true);
    expect(ui.inbox?.busy?.()).toBe(false);
    ui.inbox?.onNotice?.(notice({ said: "Call mum" }));
    expect(net.hits).toEqual([]);
  });

  test("off: a second notice is held back until the first has played, then taken", () => {
    vi.useFakeTimers();
    try {
      renderHook(() => useOrb(), { wrapper: ui.session.wrapper });
      // Two seconds of 16 kHz PCM16.
      ui.inbox?.onNotice?.({
        ...notice({ said: "Your report is ready" }),
        pcm: new Uint8Array(64_000),
      });
      expect(ui.inbox?.busy?.()).toBe(true);
      vi.advanceTimersByTime(2000);
      expect(ui.inbox?.busy?.()).toBe(true);
      vi.advanceTimersByTime(600);
      expect(ui.inbox?.busy?.()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test("off: silencing a notice (a press, the stop tool) stops holding the next one back", async () => {
    const { result } = renderHook(() => useOrb(), { wrapper: ui.session.wrapper });
    ui.inbox?.onNotice?.({ ...notice(), pcm: new Uint8Array(64_000) });
    expect(ui.inbox?.busy?.()).toBe(true);
    act(() => ui.session.update({ customEvents: [{ id: 1, event: "stop", data: {} }] }));
    expect(ui.inbox?.busy?.()).toBe(false);
    ui.inbox?.onNotice?.({ ...notice(), pcm: new Uint8Array(64_000) });
    await act(() => result.current.toggle());
    expect(ui.inbox?.busy?.()).toBe(false);
  });

  test("live: held back only while the agent is mid-reply", () => {
    ui.session.update({ running: true, state: "listening" });
    const { rerender } = renderHook(() => useOrb(), { wrapper: ui.session.wrapper });
    expect(ui.inbox?.play).toBe(false);
    expect(ui.inbox?.busy?.()).toBe(false);
    for (const state of ["speaking", "thinking", "connecting"]) {
      act(() => ui.session.update({ state }));
      rerender();
      expect(ui.inbox?.busy?.(), state).toBe(true);
    }
  });

  test("live: what the notice said is handed to this session to say", async () => {
    const net = installStubFetchRoutes({ [SAY]: { body: { said: true } } });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    ui.session.update({ running: true, state: "listening" });
    renderHook(() => useOrb(), { wrapper: ui.session.wrapper });
    ui.inbox?.onNotice?.(notice({ said: "Time to call mum" }));
    await vi.waitFor(() => expect(net.hits).toHaveLength(1));
    expect(net.hits[0]?.json).toEqual({ sessionId: "sess-1", text: "Time to call mum" });
    await flush();
    expect(warn).not.toHaveBeenCalled();
  });

  test("live: a notice the session didn't say, or couldn't be reached for, is logged", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    installStubFetchRoutes({ [SAY]: { body: { said: false } } });
    ui.session.update({ running: true, state: "listening" });
    renderHook(() => useOrb(), { wrapper: ui.session.wrapper });
    ui.inbox?.onNotice?.(notice({ said: "hello" }));
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith("notice not said in the live session", "run-1"),
    );

    installStubFetchRoutes({ [SAY]: { status: 500, body: { error: "gone" } } });
    ui.inbox?.onNotice?.(notice({ said: "hello" }));
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(2));
    expect(String(warn.mock.calls[1]?.[1])).toContain("gone");
  });

  test("live: nothing is sent without a session id or without words to say", () => {
    const net = installStubFetchRoutes({});
    ui.session.update({ running: true, state: "listening" });
    const { rerender } = renderHook(() => useOrb(), { wrapper: ui.session.wrapper });
    ui.inbox?.onNotice?.(notice());
    ui.inbox?.onNotice?.(notice({ said: 42 }));
    ui.inbox?.onNotice?.(notice({ said: "   " }));
    ui.sessionId = undefined;
    rerender();
    ui.inbox?.onNotice?.(notice({ said: "hi" }));
    expect(net.hits).toEqual([]);
  });
});
