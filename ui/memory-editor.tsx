// The memory files (memory.ts), edited the way the aai studio edits a project: a
// directory-grouped file list beside a CodeMirror buffer, ported from
// aai-studio-client's panes/code-view.tsx (FileNav, FileBuffer) with Markdown in place of
// TypeScript. Loaded lazily (ui/orb.tsx): CodeMirror is most of this page's weight, and
// the orb never needs it.
//
// Drafts are held here, above the per-file buffer, so switching files keeps unsaved text
// (the studio's file-drafts.ts lesson). A file the agent rewrote while you had unsaved
// changes is flagged rather than silently replaced.

import { errorMessage, routeFetch, useFlash, useRoute } from "@alexkroman1/aai-ui";
import { markdown } from "@codemirror/lang-markdown";
import CodeMirror, { EditorView } from "@uiw/react-codemirror";
import { type ReactNode, useCallback, useEffect, useState } from "react";
// Type-only: erased from the bundle, so no server code reaches the page.
import type { MemoryEntry, MemoryFile } from "../src/memory/memory.ts";
import { sheetButton as btn, useEscapeToClose } from "./sheet.ts";

type Listing = { files: MemoryEntry[]; purposes: Record<string, string> };

/** One file's editor state: what the server last had, and what the editor shows. */
type Buffer = { base: string; draft: string; conflict: boolean };

const extensions = [markdown(), EditorView.lineWrapping];

export default function MemoryEditor({ onClose }: { onClose: () => void }): ReactNode {
  const listing = useRoute<Listing>("/memory", { pollMs: 10_000 });
  const [current, setCurrent] = useState<string>("MEMORY.md");
  const [buffers, setBuffers] = useState<Record<string, Buffer>>({});
  const [loadError, setLoadError] = useState<string>();
  // Held here, not in the file's pane, and addressed to a file: a delete replaces its pane
  // (MEMORY.md opens), and what happened is said there, never on whichever file is next.
  const { value: status, flash } = useFlash<{ path: string; text: string }>();
  // Expanded: the file list folds away and the open file takes the whole width. Kept here,
  // above the per-file buffer, so it stays put while you switch files.
  const [expanded, setExpanded] = useState(false);

  // Load a file the first time it is opened, re-read it on every poll of the list whose
  // updated_at moved (the agent writes these during and after conversations), and again
  // whenever `reread` is bumped: after a reset, whose updated_at may not move at all.
  const stamp = listing.data?.files.find((f) => f.path === current)?.updated_at ?? null;
  const [reread, setReread] = useState(0);
  useEffect(() => {
    let live = true;
    // `v` is the list's updated_at for this file, a new one meaning the agent wrote it, and
    // `r` the re-read count: either changing is a fresh read, never a cached one.
    const query = `path=${encodeURIComponent(current)}&v=${encodeURIComponent(stamp ?? "")}`;
    routeFetch<MemoryFile>("GET", `/memory/file?${query}&r=${reread}`)
      .then((file) => {
        if (!live) return;
        setLoadError(undefined);
        setBuffers((all) => {
          const had = all[current];
          if (!had)
            return {
              ...all,
              [current]: { base: file.content, draft: file.content, conflict: false },
            };
          if (file.content === had.base) return all;
          const dirty = had.draft !== had.base;
          // Clean: take the server's version. Dirty: keep their text, say it changed.
          return {
            ...all,
            [current]: dirty
              ? { ...had, base: file.content, conflict: true }
              : { base: file.content, draft: file.content, conflict: false },
          };
        });
      })
      .catch((err: unknown) => live && setLoadError(errorMessage(err)));
    return () => {
      live = false;
    };
  }, [current, stamp, reread]);

  const edit = useCallback((path: string, draft: string) => {
    setBuffers((all) => {
      const had = all[path];
      return had ? { ...all, [path]: { ...had, draft } } : all;
    });
  }, []);

  const save = useCallback(
    async (path: string, content: string) => {
      await routeFetch("PUT", "/memory/file", { path, content });
      setBuffers((all) => ({ ...all, [path]: { base: content, draft: content, conflict: false } }));
      listing.reload();
    },
    [listing],
  );

  const remove = useCallback(
    async (path: string) => {
      await routeFetch("DELETE", `/memory/file?path=${encodeURIComponent(path)}`);
      // Gone on the server, so gone here: the old text can't stay open for a Save to write
      // back. The load effect reads what replaces it.
      setBuffers(({ [path]: _gone, ...rest }) => rest);
      listing.reload();
      // A daily note, routine or artifact: MEMORY.md opens in its place. A root file: its default.
      const next = path.includes("/") ? "MEMORY.md" : path;
      setCurrent(next);
      setReread((n) => n + 1);
      flash({ path: next, text: next === path ? "reset" : `deleted ${path}` });
    },
    [listing, flash],
  );

  const paths = listing.data?.files.map((f) => f.path) ?? [];
  const dirty = new Set(
    Object.entries(buffers)
      .filter(([, b]) => b.draft !== b.base)
      .map(([p]) => p),
  );
  // Done and Escape both come through here, so neither drops unsaved text unasked.
  const close = () => {
    if (dirty.size && !confirm("Close without saving your changes?")) return;
    onClose();
  };
  useEscapeToClose(close);

  return (
    <div className="fixed inset-0 z-20 flex flex-col bg-aai-bg text-aai-text">
      <header className="flex items-center justify-between gap-4 px-4 py-3 pt-[max(0.75rem,env(safe-area-inset-top))] border-b border-aai-border">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">Memory</h2>
          <p className="text-xs opacity-60 truncate">
            {listing.data?.purposes[current] ??
              (current.startsWith("memory/")
                ? "What happened that day, one section per conversation"
                : current.startsWith("routines/")
                  ? "How you like one kind of task done, learned from your conversations"
                  : current.startsWith("artifacts/")
                    ? "Something the assistant wrote for you to keep"
                    : "")}
          </p>
        </div>
        <button type="button" className={btn} onClick={close}>
          Done
        </button>
      </header>
      <div className="flex flex-1 min-h-0">
        {!expanded && (
          <FileNav paths={paths} dirty={dirty} currentFile={current} onSelectFile={setCurrent} />
        )}
        {buffers[current] ? (
          <FileBuffer
            key={current}
            path={current}
            buffer={buffers[current]}
            status={status?.path === current ? status.text : null}
            flash={(text) => flash({ path: current, text })}
            expanded={expanded}
            onToggleExpanded={() => setExpanded((e) => !e)}
            onEdit={edit}
            onSave={save}
            onDelete={remove}
          />
        ) : (
          <p className="p-6 text-sm opacity-60">{loadError ?? "Loading…"}</p>
        )}
      </div>
    </div>
  );
}

/** File navigation: a directory-grouped list, root files first (studio FileNav). */
function FileNav({
  paths,
  dirty,
  currentFile,
  onSelectFile,
}: {
  paths: string[];
  dirty: ReadonlySet<string>;
  currentFile: string | null;
  onSelectFile: (path: string) => void;
}): ReactNode {
  const groups = new Map<string, string[]>();
  for (const path of paths) {
    const slash = path.lastIndexOf("/");
    const dir = slash === -1 ? "" : path.slice(0, slash);
    const entries = groups.get(dir);
    if (entries) entries.push(path);
    else groups.set(dir, [path]);
  }
  const dirs = [...groups].sort(([a], [b]) => (a === "" ? -1 : b === "" ? 1 : a.localeCompare(b)));

  return (
    <nav
      aria-label="Memory files"
      className="w-44 md:w-56 shrink-0 overflow-y-auto border-r border-aai-border bg-aai-surface py-1"
    >
      {dirs.map(([dir, entries]) => (
        <div key={dir || "/"}>
          {dir && (
            <div className="truncate px-3 pt-2 pb-0.5 font-mono text-[10px] opacity-50" title={dir}>
              {dir}/
            </div>
          )}
          {entries.map((path) => {
            const active = path === currentFile;
            return (
              <button
                type="button"
                key={path}
                aria-current={active ? "true" : undefined}
                title={path}
                className={`block w-full cursor-pointer truncate border-0 px-3 py-1.5 text-left font-mono text-xs ${
                  dir ? "pl-5" : ""
                } ${active ? "bg-aai-bg text-aai-primary" : "bg-transparent opacity-70 hover:opacity-100"}`}
                onClick={() => onSelectFile(path)}
              >
                {path.slice(path.lastIndexOf("/") + 1)}
                {dirty.has(path) ? " •" : ""}
              </button>
            );
          })}
        </div>
      ))}
    </nav>
  );
}

/** One open file (studio FileBuffer): CodeMirror, ⌘S/Ctrl-S to save, a status line. */
function FileBuffer({
  path,
  buffer,
  status,
  flash,
  expanded,
  onToggleExpanded,
  onEdit,
  onSave,
  onDelete,
}: {
  path: string;
  buffer: Buffer;
  status: string | null;
  flash: (message: string) => void;
  expanded: boolean;
  onToggleExpanded: () => void;
  onEdit: (path: string, value: string) => void;
  onSave: (path: string, content: string) => Promise<void>;
  onDelete: (path: string) => Promise<void>;
}): ReactNode {
  const { draft, base, conflict } = buffer;
  const dirty = draft !== base;
  // A daily note, routine or artifact is deleted; a root file goes back to its default.
  const daily = path.includes("/");

  const save = async () => {
    try {
      await onSave(path, draft);
      flash("saved");
    } catch (err) {
      flash(errorMessage(err));
    }
  };
  const reset = async () => {
    const what = daily ? `Delete ${path}?` : `Reset ${path} to its default?`;
    if (!confirm(what)) return;
    try {
      // What happened is said by the editor (MemoryEditor's remove), on the file it shows.
      await onDelete(path);
    } catch (err) {
      flash(errorMessage(err));
    }
  };

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-auto">
        <CodeMirror
          value={draft}
          onChange={(value) => onEdit(path, value)}
          extensions={extensions}
          theme="dark"
          height="100%"
          // 16px: anything smaller and iOS zooms the page when the editor takes focus.
          style={{ height: "100%", fontSize: 16 }}
          basicSetup={{ lineNumbers: false, foldGutter: false, highlightActiveLine: false }}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "s") {
              e.preventDefault();
              void save();
            }
          }}
        />
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-aai-border px-3 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
        <button type="button" className={btn} onClick={() => void save()} disabled={!dirty}>
          Save
        </button>
        <button type="button" className={btn} onClick={() => void reset()}>
          {daily ? "Delete" : "Reset"}
        </button>
        <button
          type="button"
          className={btn}
          aria-pressed={expanded}
          title={
            expanded ? "Show the file list" : "Hide the file list so this file fills the screen"
          }
          onClick={onToggleExpanded}
        >
          {expanded ? "Show files" : "Expand"}
        </button>
        <span className="font-mono text-xs opacity-60">
          {path}
          {dirty ? " •" : ""}
        </span>
        {conflict && (
          <span className="text-xs text-red-400">
            changed by the assistant: saving will overwrite its version
          </span>
        )}
        <span className="text-xs opacity-60">{status ?? ""}</span>
      </div>
    </div>
  );
}
