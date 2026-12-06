// @vitest-environment jsdom
// The orb's behaviour (ui/use-orb.ts): one press goes live, the next goes quiet with
// disconnect() (never end(), so the next press resumes the same session); the first press
// waits for the location answer; Space does the same except while typing or on a button;
// nothing is ever played from the inbox: queued notices are handed to the live agent
// (POST /api/announce) once per connect and on each notice while live; and the agent's
// `stop` tool cuts it off.

import { installStubFetchRoutes } from "@alexkroman1/aai/testing/vitest";
import { act, fireEvent, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { fakeNavigator, flush } from "#test/helpers/ui-browser.ts";
import { called, ui } from "#test/helpers/ui-session.ts";
import { useOrb } from "./use-orb.ts";

vi.mock(import("@alexkroman1/aai-ui"), async (original) => ({
  ...(await original()),
  ...(await import("#test/helpers/ui-session.ts")).inboxHook,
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

const ANNOUNCE = "POST http://localhost:3000/api/announce";

/** The orb, pressed live, with the session then reporting `snapshot`. */
async function pressedLive(snapshot: Parameters<typeof ui.session.update>[0]) {
  const hook = renderHook(() => useOrb(), { wrapper: ui.session.wrapper });
  await act(() => hook.result.current.toggle());
  act(() => ui.session.update({ started: true, ...snapshot }));
  chimes.length = 0;
  return hook;
}

beforeEach(() => {
  ui.reset();
  // A live orb hands over what was queued meanwhile; a spec that cares installs its own.
  installStubFetchRoutes({ [ANNOUNCE]: { body: { told: 0 } } });
  chimes.length = 0;
  fakeNavigator("denied");
});

describe("pressing the orb", () => {
  test("off, a press starts the session with the start chime", async () => {
    const { result } = renderHook(() => useOrb(), { wrapper: ui.session.wrapper });
    expect(result.current).toMatchObject({ state: "off", live: false });
    await act(() => result.current.toggle());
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
    const { result } = await pressedLive({ running: true, state: "listening" });
    expect(result.current.live).toBe(true);
    const started = called("start");
    await act(() => result.current.toggle());
    expect(chimes).toEqual(["stop"]);
    expect(called("disconnect")).toBe(1);
    expect(called("end")).toBe(0);
    expect(called("start")).toBe(started);
  });

  test("the first press waits for the location answer, so the connect carries it", async () => {
    const nav = fakeNavigator("prompt");
    const { result } = renderHook(() => useOrb(), { wrapper: ui.session.wrapper });
    act(() => result.current.toggle());
    await act(flush);
    expect(nav.asks).toHaveLength(1);
    expect(called("start")).toBe(0);
    expect(result.current.state).toBe("connecting");
    nav.pending[0]?.ok(1, 2);
    await act(flush);
    expect(called("start")).toBe(1);
  });
});

describe("what the orb shows", () => {
  test.each([
    [{ running: false, state: "disconnected" }, "off"],
    [{ running: true, state: "connecting" }, "connecting"],
    [{ running: true, state: "ready" }, "listening"],
    [{ running: true, state: "listening" }, "listening"],
    [{ running: true, state: "thinking" }, "thinking"],
    [{ running: true, state: "speaking" }, "speaking"],
    [{ running: true, state: "error" }, "error"],
  ] as const)("%o shows %s", async (snapshot, shown) => {
    const { result } = snapshot.running
      ? await pressedLive(snapshot)
      : renderHook(() => useOrb(), { wrapper: ui.session.wrapper });
    expect(result.current.state).toBe(shown);
  });

  test("a failure that ended the session shows as an error until the next press", async () => {
    const error = { code: "connection", message: "unreachable", fatal: true } as const;
    ui.session.update({ running: false, state: "disconnected", error });
    const { result } = renderHook(() => useOrb(), { wrapper: ui.session.wrapper });
    expect(result.current.state).toBe("error");
    // The next press clears it: live again, the orb listens.
    await act(() => result.current.toggle());
    act(() => ui.session.update({ running: true, state: "listening", error: null }));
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
    input.remove();
    button.remove();
  });
});

describe("the agent's stop tool", () => {
  test("live: cuts the reply, plays the stop chime and goes quiet", async () => {
    await pressedLive({ running: true, state: "speaking" });
    act(() => ui.session.update({ customEvents: [{ id: 1, event: "stop", data: {} }] }));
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

describe("queued notices", () => {
  const notice = {
    id: "run-1",
    event: "notice",
    data: { event: "reminder" },
    pcm: new Uint8Array(),
  };

  test("off: nothing is played, nothing is held back, nothing is sent", () => {
    const net = installStubFetchRoutes({});
    renderHook(() => useOrb(), { wrapper: ui.session.wrapper });
    expect(ui.inbox?.play).toBe(false);
    expect(ui.inbox?.busy?.()).toBe(false);
    ui.inbox?.onNotice?.(notice);
    expect(net.hits).toEqual([]);
  });

  test("turned on: once the session is up, what was queued is handed to it, once", async () => {
    const net = installStubFetchRoutes({ [ANNOUNCE]: { body: { told: 2 } } });
    ui.session.update({ running: true, state: "connecting" });
    const { rerender } = renderHook(() => useOrb(), { wrapper: ui.session.wrapper });
    expect(net.hits).toEqual([]);
    for (const state of ["listening", "speaking", "listening"]) {
      act(() => ui.session.update({ state }));
      rerender();
    }
    await vi.waitFor(() => expect(net.hits).toHaveLength(1));
    expect(net.hits[0]?.json).toEqual({ sessionId: "sess-1" });
  });

  test("turned off and on again: asked again on the new connect", async () => {
    const net = installStubFetchRoutes({ [ANNOUNCE]: { body: { told: 0 } } });
    ui.session.update({ running: true, state: "listening" });
    const { rerender } = renderHook(() => useOrb(), { wrapper: ui.session.wrapper });
    act(() => ui.session.update({ running: false, state: "disconnected" }));
    rerender();
    act(() => ui.session.update({ running: true, state: "listening" }));
    rerender();
    await vi.waitFor(() => expect(net.hits).toHaveLength(2));
  });

  test("live: each notice is the cue to hand it over, even mid-reply (the agent queues it)", async () => {
    const net = installStubFetchRoutes({ [ANNOUNCE]: { body: { told: 1 } } });
    ui.session.update({ running: true, state: "speaking" });
    renderHook(() => useOrb(), { wrapper: ui.session.wrapper });
    expect(ui.inbox?.busy?.()).toBe(false);
    await vi.waitFor(() => expect(net.hits).toHaveLength(1));
    ui.inbox?.onNotice?.(notice);
    await vi.waitFor(() => expect(net.hits).toHaveLength(2));
  });

  test("a failed hand-over is logged; nothing is sent without a session id", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const net = installStubFetchRoutes({ [ANNOUNCE]: { status: 500, body: { error: "gone" } } });
    ui.session.update({ running: true, state: "listening" });
    ui.sessionId = undefined;
    const { rerender } = renderHook(() => useOrb(), { wrapper: ui.session.wrapper });
    ui.inbox?.onNotice?.(notice);
    expect(net.hits).toEqual([]);
    ui.sessionId = "sess-1";
    rerender();
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        "notices not handed to the live session",
        expect.anything(),
      ),
    );
    expect(String(warn.mock.calls[0]?.[1])).toContain("gone");
  });
});
