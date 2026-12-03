// @vitest-environment jsdom
// The Microphone sheet (ui/mic-sheet.tsx) and its store (ui/mic.ts): four switches over
// the browser's mic processing, starting at the SDK's defaults, saved in this browser as
// only what differs from them, and read back as exactly what mountClient's
// `micProcessing` getter hands the mic. Anything unreadable in storage is the defaults.

import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import { isOn, micProcessing, micStore, parseMic, saveMic, withFlag } from "./ui/mic.ts";
import { MicSheet } from "./ui/mic-sheet.tsx";

afterEach(() => micStore.set(undefined));

describe("the saved choices", () => {
  test("nothing saved is the SDK's defaults: only echo cancellation on", () => {
    expect(micProcessing()).toEqual({});
    expect(isOn({}, "echoCancellation")).toBe(true);
    expect(isOn({}, "voiceIsolation")).toBe(false);
    expect(isOn({}, "noiseSuppression")).toBe(false);
    expect(isOn({}, "autoGainControl")).toBe(false);
  });

  test("only what differs from the default is kept, and all-default forgets the entry", () => {
    const on = withFlag({}, "voiceIsolation", true);
    expect(on).toEqual({ voiceIsolation: true });
    expect(withFlag(on, "voiceIsolation", false)).toEqual({});
    expect(withFlag({}, "echoCancellation", false)).toEqual({ echoCancellation: false });

    saveMic(on);
    expect(micProcessing()).toEqual({ voiceIsolation: true });
    saveMic({});
    expect(micStore.get()).toBe("");
  });

  test.each([
    ["not JSON", "{"],
    ["not an object", "true"],
    ["null", "null"],
  ])("a stored value that is %s is the defaults", (_, raw) => {
    expect(parseMic(raw)).toEqual({});
  });

  test("unknown keys and non-boolean values are dropped", () => {
    expect(
      parseMic(JSON.stringify({ voiceIsolation: "yes", deviceId: "x", autoGainControl: true })),
    ).toEqual({ autoGainControl: true });
  });
});

describe("the sheet", () => {
  test("shows the defaults, saves each switch as it flips, and resets", async () => {
    render(<MicSheet onClose={() => {}} />);
    const isolation = screen.getByRole("checkbox", { name: /Voice isolation/ });
    const echo = screen.getByRole("checkbox", { name: /Echo cancellation/ });
    const reset = screen.getByRole("button", { name: "Reset to defaults" });
    expect(echo).toHaveProperty("checked", true);
    expect(isolation).toHaveProperty("checked", false);
    expect(reset).toHaveProperty("disabled", true);

    await userEvent.click(isolation);
    expect(isolation).toHaveProperty("checked", true);
    expect(micProcessing()).toEqual({ voiceIsolation: true });
    expect(reset).toHaveProperty("disabled", false);

    await userEvent.click(echo);
    expect(micProcessing()).toEqual({ voiceIsolation: true, echoCancellation: false });

    await userEvent.click(reset);
    expect(micProcessing()).toEqual({});
    expect(isolation).toHaveProperty("checked", false);
    expect(echo).toHaveProperty("checked", true);
  });

  test("each switch says what it costs", () => {
    render(<MicSheet onClose={() => {}} />);
    const noise = screen.getByRole("checkbox", { name: /Noise suppression/ });
    expect(noise.getAttribute("aria-describedby")).toBe("mic-noiseSuppression-hint");
    expect(
      screen.getByText(/Can cut quiet speech/, { selector: "#mic-noiseSuppression-hint" }),
    ).toBeTruthy();
  });

  test("Done and Escape close it", async () => {
    const close = vi.fn();
    render(<MicSheet onClose={close} />);
    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    await userEvent.keyboard("{Escape}");
    expect(close).toHaveBeenCalledTimes(2);
  });
});
