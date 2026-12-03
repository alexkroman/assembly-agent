import { useStoredValue } from "@alexkroman1/aai-ui";
import type { ReactNode } from "react";
import { isOn, MIC_FLAGS, micStore, parseMic, saveMic, withFlag } from "./mic.ts";
import { sheetButton as small, useEscapeToClose } from "./sheet.ts";

// The Microphone sheet: how the browser processes the mic before the assistant hears it
// (ui/mic.ts). Opened from the corner of the orb page, or straight from the link /#mic.
// Each switch saves as it is flipped; the mic picks it up the next time it opens.

export function MicSheet({ onClose }: { onClose: () => void }): ReactNode {
  useEscapeToClose(onClose);
  const [raw] = useStoredValue(micStore);
  const choices = parseMic(raw);
  const changed = Object.keys(choices).length > 0;

  return (
    <div className="fixed inset-0 z-10 flex justify-end bg-black/50" onClick={onClose}>
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="mic-title"
        className="flex flex-col gap-4 w-full max-w-sm h-full p-6 pt-[max(1.5rem,env(safe-area-inset-top))] pb-[max(1.5rem,env(safe-area-inset-bottom))] overflow-y-auto overscroll-contain bg-aai-surface border-l border-aai-border text-aai-text"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex items-center justify-between">
          <h2 id="mic-title" className="text-base font-semibold">
            Microphone
          </h2>
          <button type="button" className={small} onClick={onClose}>
            Done
          </button>
        </header>
        <p className="text-sm opacity-70">
          How your browser cleans up the microphone before the assistant hears it. Changes apply the
          next time you start talking.
        </p>
        <ul className="flex flex-col gap-3">
          {MIC_FLAGS.map(({ flag, label, hint }) => (
            <li key={flag}>
              <label className="flex items-start gap-3 cursor-pointer">
                <input
                  type="checkbox"
                  className="mt-1 accent-aai-primary"
                  checked={isOn(choices, flag)}
                  onChange={(e) => saveMic(withFlag(choices, flag, e.target.checked))}
                  aria-describedby={`mic-${flag}-hint`}
                />
                <span className="flex flex-col">
                  <span className="text-sm">{label}</span>
                  <span id={`mic-${flag}-hint`} className="text-xs opacity-60">
                    {hint}
                  </span>
                </span>
              </label>
            </li>
          ))}
        </ul>
        <div>
          <button type="button" className={small} disabled={!changed} onClick={() => saveMic({})}>
            Reset to defaults
          </button>
        </div>
      </section>
    </div>
  );
}
