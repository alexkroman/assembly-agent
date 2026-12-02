import { useEffect, useRef } from "react";

// What every sheet over the orb shares: one button style, and Escape closing it through
// the same `close` its Done button uses (so the Memory editor's unsaved-changes check
// holds for Escape too).

export const sheetButton =
  "px-3 py-1 rounded-lg border border-aai-border text-xs hover:border-aai-primary disabled:opacity-40";

export function useEscapeToClose(close: () => void): void {
  // The latest `close`, read at keypress: the listener is added once, not every render.
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") latest.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}

/** Whether a key event is aimed at something that takes typing (an input, an editor). */
export function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  return Boolean(el?.closest("input, textarea, select, [contenteditable], .cm-editor"));
}
