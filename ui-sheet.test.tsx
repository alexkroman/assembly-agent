// @vitest-environment jsdom
// What every sheet over the orb shares (ui/sheet.ts): Escape closes it through the
// sheet's CURRENT close (so the memory editor's unsaved-changes check applies to Escape
// too), and typing into a field or the editor is told apart from a page shortcut.

import { fireEvent, render, renderHook } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
import { isTyping, useEscapeToClose } from "./ui/sheet.ts";

describe("Escape", () => {
  test("closes through the latest close the sheet rendered with", () => {
    const first = vi.fn();
    const latest = vi.fn();
    const { rerender } = renderHook(({ close }) => useEscapeToClose(close), {
      initialProps: { close: first },
    });
    rerender({ close: latest });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(latest).toHaveBeenCalledOnce();
    expect(first).not.toHaveBeenCalled();
  });

  test("other keys leave the sheet open", () => {
    const close = vi.fn();
    renderHook(() => useEscapeToClose(close));
    fireEvent.keyDown(window, { key: "Enter" });
    fireEvent.keyDown(window, { key: "Esc" });
    expect(close).not.toHaveBeenCalled();
  });

  test("a closed sheet stops listening", () => {
    const close = vi.fn();
    const { unmount } = renderHook(() => useEscapeToClose(close));
    unmount();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(close).not.toHaveBeenCalled();
  });
});

describe("isTyping", () => {
  test("is true for fields, editable text and anything inside the code editor", () => {
    const { container } = render(
      <div>
        <input data-k="input" />
        <textarea data-k="textarea" />
        <select data-k="select" />
        <div contentEditable suppressContentEditableWarning data-k="editable">
          <b data-k="inside-editable">x</b>
        </div>
        <div className="cm-editor">
          <span data-k="cm">x</span>
        </div>
      </div>,
    );
    for (const k of ["input", "textarea", "select", "editable", "inside-editable", "cm"]) {
      expect(isTyping(container.querySelector(`[data-k="${k}"]`)), k).toBe(true);
    }
  });

  test("is false for the page itself, a button, or no target", () => {
    const { container } = render(
      <div data-k="plain">
        <button type="button" data-k="button">
          x
        </button>
      </div>,
    );
    expect(isTyping(container.querySelector('[data-k="plain"]'))).toBe(false);
    expect(isTyping(container.querySelector('[data-k="button"]'))).toBe(false);
    expect(isTyping(null)).toBe(false);
  });
});
