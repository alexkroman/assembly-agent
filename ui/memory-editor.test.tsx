// @vitest-environment jsdom
// The Memory editor (ui/memory-editor.tsx) over the agent's /api/memory routes: files
// grouped by folder, drafts kept while switching files, Save (button or ⌘S/Ctrl-S) and
// Reset/Delete behind a confirm, a file the assistant rewrote under unsaved text flagged
// rather than replaced, and Done/Escape never dropping unsaved text without asking.

import type { FetchRouteRequest, StubStepAnswer } from "@alexkroman1/aai/testing";
import { installStubFetchRoutes } from "@alexkroman1/aai/testing/vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { EditorView } from "@uiw/react-codemirror";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { MemoryEntry } from "../src/memory/memory.ts";
import MemoryEditor from "./memory-editor.tsx";

const API = "http://localhost:3000/api";

type Server = {
  files: Record<string, { content: string; updated_at: string | null }>;
  purposes?: Record<string, string>;
  answer?: (
    req: FetchRouteRequest,
  ) => StubStepAnswer | undefined | Promise<StubStepAnswer | undefined>;
};

/** The memory routes over an in-memory set of files. */
function serve(server: Server) {
  return installStubFetchRoutes([
    (req) => server.answer?.(req),
    (req) => {
      const path = req.searchParams.get("path") ?? "";
      if (req.method === "GET" && req.pathname === "/api/memory") {
        const files: MemoryEntry[] = Object.entries(server.files).map(([p, f]) => ({
          path: p,
          updated_at: f.updated_at,
          chars: f.content.length,
        }));
        return { body: { files, purposes: server.purposes ?? {} } };
      }
      if (req.method === "GET" && req.pathname === "/api/memory/file") {
        return { body: { path, ...server.files[path] } };
      }
      if (req.method === "PUT" && req.pathname === "/api/memory/file") {
        const { path: p, content } = req.json as { path: string; content: string };
        server.files[p] = { content, updated_at: "2026-12-02T10:00:00Z" };
        return { body: { ok: true } };
      }
      if (req.method === "DELETE" && req.pathname === "/api/memory/file") {
        if (path.includes("/")) delete server.files[path];
        else server.files[path] = { content: "(default)", updated_at: null };
        return { body: { ok: true } };
      }
    },
  ]);
}

const files = () => ({
  "MEMORY.md": { content: "Likes tea", updated_at: "2026-12-01T09:00:00Z" },
  "USER.md": { content: "Name: Ana", updated_at: null },
  "routines/email.md": { content: "Sign off with Ana", updated_at: "2026-11-01T09:00:00Z" },
  "memory/2026-12-01.md": { content: "Talked about tea", updated_at: "2026-12-01T09:00:00Z" },
  "memory/2026-11-30.md": { content: "Planned a trip", updated_at: "2026-11-30T09:00:00Z" },
});

/** The open CodeMirror buffer. */
function editor(): EditorView {
  const dom = document.querySelector<HTMLElement>(".cm-editor");
  const view = dom && EditorView.findFromDOM(dom);
  if (!view) throw new Error("no editor open");
  return view;
}

const text = () => editor().state.doc.toString();

/** Type at the end of the buffer, as CodeMirror would report it. */
function typeInto(more: string) {
  act(() => editor().dispatch({ changes: { from: editor().state.doc.length, insert: more } }));
}

const nav = () => within(screen.getByRole("navigation", { name: "Memory files" }));

async function open(server: Server, onClose = () => {}) {
  const net = serve(server);
  render(<MemoryEditor onClose={onClose} />);
  await nav().findByText("USER.md");
  await vi.waitFor(() => {
    if (text() !== server.files["MEMORY.md"]?.content) throw new Error("MEMORY.md not loaded yet");
  });
  return net;
}

// jsdom does no layout, and CodeMirror measures text ranges: answer "no boxes".
beforeAll(() => {
  Range.prototype.getClientRects = () => document.createElement("i").getClientRects();
  Range.prototype.getBoundingClientRect = () => document.createElement("i").getBoundingClientRect();
});

beforeEach(() => {
  vi.spyOn(window, "confirm").mockReturnValue(true);
});

describe("the file list", () => {
  test("root files first, then each folder in order; the open file is marked", async () => {
    await open({ files: files(), purposes: { "MEMORY.md": "What you told it to remember" } });
    const labels = [...screen.getByRole("navigation").querySelectorAll("div > div, button")].map(
      (el) => el.textContent,
    );
    expect(labels).toEqual([
      "MEMORY.md",
      "USER.md",
      "memory/",
      "2026-12-01.md",
      "2026-11-30.md",
      "routines/",
      "email.md",
    ]);
    expect(nav().getByText("MEMORY.md").getAttribute("aria-current")).toBe("true");
    expect(screen.getByText("What you told it to remember")).toBeTruthy();
  });

  test("root files come first whatever order the server lists them in", async () => {
    const { "MEMORY.md": memory, ...rest } = files();
    await open({
      files: { "routines/b.md": rest["routines/email.md"], ...rest, "MEMORY.md": memory },
    });
    const buttons = [...screen.getByRole("navigation").querySelectorAll("button")];
    expect(buttons.map((b) => b.title)).toEqual([
      "USER.md",
      "MEMORY.md",
      "memory/2026-12-01.md",
      "memory/2026-11-30.md",
      "routines/b.md",
      "routines/email.md",
    ]);
  });

  test("daily notes and routines explain themselves when the server gives no purpose", async () => {
    await open({ files: files() });
    await userEvent.click(nav().getByText("2026-12-01.md"));
    expect(
      await screen.findByText("What happened that day, one section per conversation"),
    ).toBeTruthy();
    await vi.waitFor(() => expect(text()).toBe("Talked about tea"));
    await userEvent.click(nav().getByText("email.md"));
    expect(await screen.findByText(/How you like one kind of task done/)).toBeTruthy();
    await userEvent.click(nav().getByText("USER.md"));
    await vi.waitFor(() => expect(text()).toBe("Name: Ana"));
    expect(screen.getByRole("heading", { name: "Memory" }).nextElementSibling?.textContent).toBe(
      "",
    );
  });

  test("shows Loading… until the file arrives, and why when it can't be read", async () => {
    const held: ((answer: StubStepAnswer) => void)[] = [];
    serve({
      files: files(),
      answer: (req) =>
        req.pathname === "/api/memory/file"
          ? new Promise<StubStepAnswer>((r) => {
              held.push(r);
            })
          : undefined,
    });
    render(<MemoryEditor onClose={() => {}} />);
    expect(screen.getByText("Loading…")).toBeTruthy();
    await vi.waitFor(() => expect(held).not.toHaveLength(0));
    await act(async () => {
      for (const answer of held) answer({ status: 500, body: { error: "storage unavailable" } });
    });
    expect(await screen.findByText("storage unavailable")).toBeTruthy();
  });
});

describe("editing and saving", () => {
  test("an edit marks the file unsaved; Save stores it and clears the mark", async () => {
    const server: Server = { files: files() };
    const net = await open(server);
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toHaveProperty("disabled", true);
    typeInto("\nAnd biscuits");
    expect(nav().getByText(/MEMORY\.md •/)).toBeTruthy();
    await userEvent.click(save);
    expect(await screen.findByText("saved")).toBeTruthy();
    // Said about MEMORY.md only: another file opened straight after doesn't show it.
    await userEvent.click(nav().getByText("USER.md"));
    await vi.waitFor(() => expect(text()).toBe("Name: Ana"));
    expect(screen.queryByText("saved")).toBeNull();
    expect(net.to(`${API}/memory/file`).find((h) => h.method === "PUT")?.json).toEqual({
      path: "MEMORY.md",
      content: "Likes tea\nAnd biscuits",
    });
    expect(nav().queryByText(/•/)).toBeNull();
    expect(server.files["MEMORY.md"]?.content).toBe("Likes tea\nAnd biscuits");
  });

  test("⌘S and Ctrl-S save from the editor; other shortcuts don't", async () => {
    const net = await open({ files: files() });
    const puts = () => net.hits.filter((h) => h.method === "PUT").length;
    typeInto("!");
    const cm = document.querySelector(".cm-editor") ?? document.body;
    fireEvent.keyDown(cm, { key: "s" });
    fireEvent.keyDown(cm, { key: "a", metaKey: true });
    expect(puts()).toBe(0);
    fireEvent.keyDown(cm, { key: "s", metaKey: true });
    await vi.waitFor(() => expect(puts()).toBe(1));
    typeInto("!");
    fireEvent.keyDown(cm, { key: "s", ctrlKey: true });
    await vi.waitFor(() => expect(puts()).toBe(2));
  });

  test("a failed save says why and keeps the text unsaved", async () => {
    await open({
      files: files(),
      answer: (req) =>
        req.method === "PUT" ? { status: 400, body: { error: "too long" } } : undefined,
    });
    typeInto("!");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("too long")).toBeTruthy();
    expect(nav().getByText(/MEMORY\.md •/)).toBeTruthy(); // still unsaved
  });

  test("switching files keeps unsaved text", async () => {
    await open({ files: files() });
    typeInto(" and coffee");
    await userEvent.click(nav().getByText("USER.md"));
    await vi.waitFor(() => expect(text()).toBe("Name: Ana"));
    await userEvent.click(nav().getByText(/MEMORY\.md/));
    await vi.waitFor(() => expect(text()).toBe("Likes tea and coffee"));
  });

  test("a load that lands after switching away is dropped", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const server: Server = {
      files: files(),
      answer: async (req) =>
        req.searchParams.get("path") === "USER.md"
          ? held.then(() => ({ body: { content: "late" } }))
          : undefined,
    };
    await open(server);
    await userEvent.click(nav().getByText("USER.md"));
    await userEvent.click(nav().getByText("MEMORY.md"));
    await act(async () => release());
    expect(text()).toBe("Likes tea");
  });
});

describe("expanding", () => {
  test("Expand hides the file list, keeps it hidden across files, and Show files brings it back", async () => {
    await open({ files: files() });
    await userEvent.click(nav().getByText("USER.md"));
    await vi.waitFor(() => expect(text()).toBe("Name: Ana"));
    typeInto("!");
    await userEvent.click(screen.getByRole("button", { name: "Expand" }));
    expect(screen.queryByRole("navigation", { name: "Memory files" })).toBeNull();
    // The open file and its unsaved text are untouched.
    expect(text()).toBe("Name: Ana!");
    const show = screen.getByRole("button", { name: "Show files" });
    expect(show.getAttribute("aria-pressed")).toBe("true");
    await userEvent.click(show);
    expect(nav().getByText(/USER\.md •/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Expand" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
  });
});

describe("when the assistant rewrites the open file", () => {
  async function rewrite(server: Server, content: string) {
    server.files["MEMORY.md"] = { content, updated_at: "2026-12-02T11:00:00Z" };
    await act(() => vi.advanceTimersByTimeAsync(10_000));
  }

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    return () => vi.useRealTimers();
  });

  test("a clean buffer takes the new version", async () => {
    const server: Server = { files: files() };
    await open(server);
    await rewrite(server, "Likes green tea");
    await vi.waitFor(() => expect(text()).toBe("Likes green tea"));
    expect(screen.queryByText(/changed by the assistant/)).toBeNull();
  });

  test("unsaved text is kept and flagged; saving overwrites and clears the flag", async () => {
    const server: Server = { files: files() };
    await open(server);
    typeInto(" (mine)");
    await rewrite(server, "Likes green tea");
    expect(await screen.findByText(/changed by the assistant/)).toBeTruthy();
    expect(text()).toBe("Likes tea (mine)");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(screen.queryByText(/changed by the assistant/)).toBeNull());
    expect(server.files["MEMORY.md"]?.content).toBe("Likes tea (mine)");
  });

  test("a new stamp with the same text changes nothing", async () => {
    const server: Server = { files: files() };
    await open(server);
    typeInto("!");
    await rewrite(server, "Likes tea");
    await act(() => vi.advanceTimersByTimeAsync(50));
    expect(screen.queryByText(/changed by the assistant/)).toBeNull();
    expect(text()).toBe("Likes tea!");
  });
});

describe("reset and delete", () => {
  test("a root file is reset to its default after a confirm", async () => {
    const server: Server = { files: files() };
    const net = await open(server);
    await userEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(window.confirm).toHaveBeenCalledWith("Reset MEMORY.md to its default?");
    await vi.waitFor(() =>
      expect(net.hits.filter((h) => h.method === "DELETE").map((h) => h.url)).toEqual([
        `${API}/memory/file?path=MEMORY.md`,
      ]),
    );
    await vi.waitFor(() => expect(text()).toBe("(default)"));
    expect(await screen.findByText("reset")).toBeTruthy();
  });

  test("a root file nobody has written resets without getting stuck on Loading…", async () => {
    // USER.md's updated_at is null before and after: the list never changes, so only
    // reading the default straight after the reset can show it.
    await open({ files: files() });
    await userEvent.click(nav().getByText("USER.md"));
    await vi.waitFor(() => expect(text()).toBe("Name: Ana"));
    await userEvent.click(screen.getByRole("button", { name: "Reset" }));
    await vi.waitFor(() => expect(text()).toBe("(default)"));
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(await screen.findByText("reset")).toBeTruthy();
  });

  test("a daily note is deleted and the editor goes back to MEMORY.md", async () => {
    const server: Server = { files: files() };
    await open(server);
    await userEvent.click(nav().getByText("2026-11-30.md"));
    await vi.waitFor(() => expect(text()).toBe("Planned a trip"));
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(window.confirm).toHaveBeenCalledWith("Delete memory/2026-11-30.md?");
    await vi.waitFor(() => expect(text()).toBe("Likes tea"));
    await vi.waitFor(() => expect(nav().queryByText("2026-11-30.md")).toBeNull());
    // Said on the MEMORY.md pane that replaced it.
    expect(await screen.findByText("deleted memory/2026-11-30.md")).toBeTruthy();
  });

  test("a reset whose default can't be read leaves no old text to save back", async () => {
    let deleted = false;
    await open({
      files: files(),
      answer: (req) => {
        if (req.method === "DELETE") deleted = true;
        const reread = deleted && req.method === "GET" && req.pathname === "/api/memory/file";
        return reread ? { status: 503, body: { error: "unavailable" } } : undefined;
      },
    });
    await userEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(await screen.findByText("unavailable")).toBeTruthy();
    // The pane holding "Likes tea" is gone, and with it any Save of it.
    expect(document.querySelector(".cm-editor")).toBeNull();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });

  test("declining the confirm deletes nothing", async () => {
    vi.mocked(window.confirm).mockReturnValue(false);
    const net = await open({ files: files() });
    await userEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(net.hits.some((h) => h.method === "DELETE")).toBe(false);
  });

  test("a failed reset says why and keeps the file", async () => {
    await open({
      files: files(),
      answer: (req) =>
        req.method === "DELETE" ? { status: 409, body: { error: "locked" } } : undefined,
    });
    await userEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(await screen.findByText("locked")).toBeTruthy();
    expect(text()).toBe("Likes tea");
  });
});

describe("closing", () => {
  test("with nothing unsaved, Done and Escape close without asking", async () => {
    const onClose = vi.fn();
    await open({ files: files() }, onClose);
    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(window.confirm).not.toHaveBeenCalled();
  });

  test("with unsaved text, Done and Escape ask first and stay open on No", async () => {
    const onClose = vi.fn();
    await open({ files: files() }, onClose);
    typeInto("!");
    vi.mocked(window.confirm).mockReturnValue(false);
    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(window.confirm).toHaveBeenCalledWith("Close without saving your changes?");
    expect(onClose).not.toHaveBeenCalled();
    vi.mocked(window.confirm).mockReturnValue(true);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });
});
