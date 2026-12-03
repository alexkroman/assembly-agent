import { useRoute, useRouteMutation } from "@alexkroman1/aai-ui";
import type { ReactNode } from "react";
import type { ArtifactEntry } from "../artifacts.ts";
import { sheetButton as small, useEscapeToClose } from "./sheet.ts";

// What the assistant built for them (artifacts.ts): pages, documents and files, newest
// first. Opened from the corner of the orb page, or straight from the link /#artifacts.
// Each opens in a tab of its own (server.mjs serves it sandboxed) or downloads; the list
// is polled while the sheet is open, so one being built shows up ready on its own.

const KIND_LABEL: Record<ArtifactEntry["kind"], string> = {
  page: "Page",
  document: "Document",
  markdown: "Markdown",
  spreadsheet: "Spreadsheet",
  other: "File",
};

export const POLL_MS = 5000;

export function ArtifactsSheet({ onClose }: { onClose: () => void }): ReactNode {
  useEscapeToClose(onClose);
  return (
    <div className="fixed inset-0 z-10 flex justify-end bg-black/50" onClick={onClose}>
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="artifacts-title"
        className="flex flex-col gap-4 w-full max-w-sm h-full p-6 pt-[max(1.5rem,env(safe-area-inset-top))] pb-[max(1.5rem,env(safe-area-inset-bottom))] overflow-y-auto overscroll-contain bg-aai-surface border-l border-aai-border text-aai-text"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex items-center justify-between">
          <h2 id="artifacts-title" className="text-base font-semibold">
            Artifacts
          </h2>
          <button type="button" className={small} onClick={onClose}>
            Done
          </button>
        </header>
        <Artifacts />
      </section>
    </div>
  );
}

function Artifacts(): ReactNode {
  const list = useRoute<{ artifacts: ArtifactEntry[] }>("/artifacts", { pollMs: POLL_MS });
  const { run, busy, error } = useRouteMutation({ onSettled: list.reload });
  const artifacts = list.data?.artifacts;
  return (
    <>
      <p className="text-sm opacity-60 leading-relaxed">
        Pages, documents and files the assistant made for you. Ask for one by voice, like “make me a
        printable packing list”.
      </p>
      {artifacts &&
        (artifacts.length ? (
          <ul className="flex flex-col gap-4">
            {artifacts.map((a) => (
              <li key={a.slug} className="flex flex-col gap-1">
                <span className="text-sm [overflow-wrap:anywhere]">{a.name}</span>
                <span className="text-xs opacity-60">
                  {KIND_LABEL[a.kind]} · {a.slug}.{a.extension} · {statusText(a)}
                </span>
                <span className="flex gap-2 pt-1">
                  {a.status === "ready" && <Links a={a} />}
                  <button
                    type="button"
                    className={small}
                    disabled={busy === a.slug}
                    onClick={() =>
                      void run("DELETE", `/artifacts/${a.slug}`, undefined, { key: a.slug })
                    }
                  >
                    Delete
                  </button>
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm opacity-60">Nothing made yet.</p>
        ))}
      {(error ?? list.error) && <p className="text-sm text-red-400">{error ?? list.error}</p>}
    </>
  );
}

function Links({ a }: { a: ArtifactEntry }): ReactNode {
  const href = `/artifacts/${a.slug}.${a.extension}`;
  return (
    <>
      <a className={small} href={href} target="_blank" rel="noopener noreferrer">
        Open
      </a>
      <a className={small} href={`${href}?download=1`} download={`${a.slug}.${a.extension}`}>
        Download
      </a>
    </>
  );
}

/** "Ready", "Building…", or why it failed. */
export function statusText(a: Pick<ArtifactEntry, "status" | "error">): string {
  if (a.status === "building") return "Building…";
  if (a.status === "failed") return `Failed${a.error ? `: ${a.error}` : ""}`;
  return "Ready";
}
