// @vitest-environment jsdom
// The page (ui/orb.tsx): one orb whose label, pressed state and look follow the session
// (off → connecting → listening/thinking/speaking, or error), and two sheets that live in
// the address (#apps, #memory, #mic) so each can be linked to, closed back to the bare page.

import { installStubFetchRoutes } from "@alexkroman1/aai/testing/vitest";
import { act, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { called, ui } from "./test-ui-session.ts";
import { ORB_CSS, Orb } from "./ui/orb.tsx";

vi.mock(import("@alexkroman1/aai-ui"), async (original) => ({
  ...(await original()),
  ...(await import("./test-ui-session.ts")).inboxHook,
}));

vi.hoisted(() => {
  vi.stubGlobal(
    "Audio",
    class {
      play() {
        return Promise.resolve();
      }
    },
  );
});

beforeAll(() => {
  // CodeMirror (the memory sheet) measures text; jsdom has no layout.
  Range.prototype.getClientRects = () => document.createElement("i").getClientRects();
  Range.prototype.getBoundingClientRect = () => document.createElement("i").getBoundingClientRect();
});

beforeEach(() => {
  ui.reset();
  history.replaceState(null, "", "/?from=test");
  vi.stubGlobal("navigator", {
    permissions: { query: () => Promise.resolve({ state: "denied" }) },
  });
  installStubFetchRoutes([
    (req) => {
      const path = req.pathname;
      if (path === "/api/apps") return { body: { apps: [] } };
      if (path === "/api/watches") return { body: { watches: [] } };
      if (path === "/api/memory") return { body: { files: [], purposes: {} } };
      if (path === "/api/memory/file") return { body: { path: "MEMORY.md", content: "Likes tea" } };
      // A live orb hands over what was queued meanwhile: nothing, here.
      if (path === "/api/announce") return { body: { told: 0 } };
    },
  ]);
});

const orb = () => screen.getByRole("button", { pressed: ui.session.getSnapshot().running });

describe("the orb", () => {
  test("off, it invites a press; pressing goes live", async () => {
    render(<Orb />, { wrapper: ui.session.wrapper });
    expect(orb().getAttribute("aria-label")).toBe("Start talking");
    expect(orb().getAttribute("aria-pressed")).toBe("false");
    await userEvent.click(orb());
    expect(called("start")).toBe(1);
  });

  test("its label, look and announcement follow the session", () => {
    const { container } = render(<Orb />, { wrapper: ui.session.wrapper });
    const stage = container.querySelector("main");
    const steps = [
      [{ running: true, state: "connecting" }, "connecting", "Connecting, press to stop"],
      [{ running: true, state: "listening" }, "listening", "Listening, press to stop"],
      [{ running: true, state: "thinking" }, "thinking", "Thinking, press to stop"],
      [{ running: true, state: "speaking" }, "speaking", "Speaking, press to stop"],
      [{ running: true, state: "error" }, "error", "Couldn't reach the agent, press to try again"],
      [{ running: false, state: "disconnected" }, "off", "Start talking"],
    ] as const;
    for (const [snapshot, look, label] of steps) {
      act(() => ui.session.update(snapshot));
      expect(stage?.dataset.state, look).toBe(look);
      expect(orb().dataset.state).toBe(look);
      expect(orb().getAttribute("aria-label")).toBe(label);
      expect(orb().getAttribute("aria-pressed")).toBe(String(snapshot.running));
      expect(screen.getByText(label, { selector: "[aria-live]" })).toBeTruthy();
    }
  });

  test("every state has its own look in the page stylesheet", () => {
    for (const state of ["connecting", "listening", "thinking", "speaking", "error"]) {
      expect(ORB_CSS).toContain(`.orb-stage[data-state="${state}"]`);
    }
  });
});

describe("the corner links", () => {
  test("lead to Memory, Apps, Microphone and sign-out", () => {
    render(<Orb />, { wrapper: ui.session.wrapper });
    const settings = screen.getByRole("navigation", { name: "Settings" });
    expect([...settings.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual([
      "#memory",
      "#apps",
      "#mic",
      "/logout",
    ]);
  });

  test("Apps opens its sheet, and Done closes it back to the bare address", async () => {
    render(<Orb />, { wrapper: ui.session.wrapper });
    await userEvent.click(screen.getByRole("link", { name: /^Apps/ }));
    expect(await screen.findByRole("dialog", { name: "Apps" })).toBeTruthy();
    expect(location.hash).toBe("#apps");
    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(`${location.pathname}${location.search}${location.hash}`).toBe("/?from=test");
  });

  test("Memory opens the editor (loaded on demand), and Escape closes it", async () => {
    render(<Orb />, { wrapper: ui.session.wrapper });
    await userEvent.click(screen.getByRole("link", { name: /^Memory/ }));
    expect(await screen.findByRole("heading", { name: "Memory" }, { timeout: 5000 })).toBeTruthy();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(screen.queryByRole("heading", { name: "Memory" })).toBeNull();
    expect(location.hash).toBe("");
  });

  test("Microphone opens its sheet, and Done closes it back to the bare address", async () => {
    render(<Orb />, { wrapper: ui.session.wrapper });
    await userEvent.click(screen.getByRole("link", { name: /^Microphone/ }));
    expect(screen.getByRole("dialog", { name: "Microphone" })).toBeTruthy();
    expect(location.hash).toBe("#mic");
    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(`${location.pathname}${location.search}${location.hash}`).toBe("/?from=test");
  });

  test("a link straight to #apps opens with the sheet up", async () => {
    history.replaceState(null, "", "/#apps");
    render(<Orb />, { wrapper: ui.session.wrapper });
    expect(screen.getByRole("dialog", { name: "Apps" })).toBeTruthy();
    await screen.findByText("Nothing connected yet.");
  });

  test("a link straight to #memory opens the editor; anything else, just the orb", async () => {
    history.replaceState(null, "", "/#memory");
    const { unmount } = render(<Orb />, { wrapper: ui.session.wrapper });
    expect(await screen.findByRole("heading", { name: "Memory" }, { timeout: 5000 })).toBeTruthy();
    unmount();
    history.replaceState(null, "", "/#elsewhere");
    render(<Orb />, { wrapper: ui.session.wrapper });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Memory" })).toBeNull();
  });
});
