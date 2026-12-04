import { createToolContext, runTool } from "@alexkroman1/aai/testing";
import { installStubFetchRoutes } from "@alexkroman1/aai/testing/vitest";
import { describe, expect, test } from "vitest";
import { renderContext, sessionContext } from "#src/context.ts";
import { installFakeSupabase, profileRows, SUPABASE_ENV } from "#test/helpers/supabase.ts";
import remember from "../../tools/remember.ts";
import searchMemory, { anyOf } from "../../tools/search_memory.ts";
import updateMemoryFile from "../../tools/update_memory_file.ts";
import {
  appendLine,
  MAX_CORE_CHARS,
  readable,
  readFiles,
  sessionSection,
  withSessionSection,
} from "./memory.ts";
import { applyEdits } from "./memory-edit.ts";
import { addOnly, keepsFacts } from "./memory-guard.ts";

// The edges of memory: a malformed edit batch refused with a reason (never half-applied),
// a refused rewrite that adds nothing leaving the file exactly as it was, a session section
// whose end marker was lost, and the memory tools when the database or the query is odd.
// These are the paths a voice turn hits when the model quotes badly or Supabase is down,
// where silently saving the wrong thing would lose a fact.

const env = SUPABASE_ENV;
const asSam = () => createToolContext({ clientId: "u_sam", env });
const owner = { env, clientId: "u_sam" };
const errorOf = (out: unknown) => String((out as { error?: unknown }).error);

describe("applyEdits refuses what it can't apply exactly", () => {
  const file = "# Memory\n- Likes tea\n- Likes tea cakes\n";

  test("an empty quote, an empty addition, and an ambiguous quote each name the edit", () => {
    expect(applyEdits(file, [{ op: "remove", old: "  " }])).toEqual({
      ok: false,
      error: "Edit 1 (remove): old is empty: quote the text to change, word for word.",
    });
    expect(
      applyEdits(file, [
        { op: "add", text: "Dog: Biscuit" },
        { op: "add", text: " " },
      ]),
    ).toEqual({ ok: false, error: "Edit 2 (add): text is empty." });
    expect(applyEdits(file, [{ op: "replace", old: "Likes tea", new: "x" }])).toEqual({
      ok: false,
      error: 'Edit 1 (replace): "Likes tea" is in the file 2 times: quote more of the line.',
    });
  });

  test("an added heading or bullet keeps its own Markdown instead of gaining a dash", () => {
    const out = applyEdits("# Memory\n", [
      { op: "add", text: "## Pets" },
      { op: "add", text: "* Biscuit   the dog" },
    ]);
    expect(out).toEqual({ ok: true, content: "# Memory\n## Pets\n* Biscuit the dog\n" });
  });

  test("removing the last line, with no newline after it, leaves no stub", () => {
    expect(applyEdits("# Memory\n- Likes tea", [{ op: "remove", old: "tea" }])).toEqual({
      ok: true,
      content: "# Memory\n",
    });
  });

  test("a replace that ends the file without a newline gets one", () => {
    expect(
      applyEdits("# Memory\n- Likes tea", [{ op: "replace", old: "tea", new: "coffee" }]),
    ).toEqual({ ok: true, content: "# Memory\n- Likes coffee\n" });
  });

  test("a batch that would leave the file empty is refused", () => {
    expect(applyEdits("- only line\n", [{ op: "remove", old: "only" }])).toEqual({
      ok: false,
      error: "That would empty the file; keep its heading.",
    });
  });
});

describe("the dream's guards", () => {
  test("a refused rewrite with nothing new returns the old file untouched", () => {
    const before = "# Memory\n- Likes tea\n";
    expect(addOnly(before, "# Memory (tidied)\n-   likes TEA\n")).toBe(before);
  });

  test("a tidy that drops a number loses a fact; a tidy of an empty file keeps them all", () => {
    expect(keepsFacts("- Sam turns 40 in May\n", "- Sam has a birthday in May\n")).toBe(false);
    expect(keepsFacts("", "- anything\n")).toBe(true);
    // Punctuation alone has no words at all.
    expect(keepsFacts("- !!\n", "")).toBe(true);
  });
});

describe("session sections whose end marker is missing", () => {
  const broken = "# 2026-11-03\n<!-- session:s1 -->\n- Booked the vet.\n";

  test("the section runs to the end of the note", () => {
    expect(sessionSection(broken, "s1")).toBe("- Booked the vet.");
  });

  test("replacing it swaps everything from its start marker on", () => {
    expect(withSessionSection(broken, "s1", "- Booked the vet for Friday.")).toBe(
      "# 2026-11-03\n<!-- session:s1 -->\n- Booked the vet for Friday.\n<!-- /session -->",
    );
    expect(readable(withSessionSection(broken, "s1", "- new"))).toBe("# 2026-11-03\n- new");
  });

  test("the first section of an empty note is the whole note", () => {
    expect(withSessionSection("  \n", "s2", "- hello")).toBe(
      "<!-- session:s2 -->\n- hello\n<!-- /session -->\n",
    );
  });
});

describe("the files, at their edges", () => {
  test("readFiles of only paths outside the layout asks the database nothing", async () => {
    const db = installFakeSupabase();
    expect(await readFiles(owner, ["../secrets.md", "notes.txt"])).toEqual(new Map());
    expect(db.requests()).toEqual([]);
  });

  test("appendLine starts a daily note nobody has written yet from nothing", async () => {
    const db = installFakeSupabase();
    expect(await appendLine(owner, "memory/2026-11-03.md", "- Booked the vet.")).toBe(
      "\n- Booked the vet.\n",
    );
    expect(db.tables.memory_files).toMatchObject([
      { client_id: "u_sam", path: "memory/2026-11-03.md", content: "\n- Booked the vet.\n" },
    ]);
  });
});

describe("remember, when the database fails", () => {
  test("a database error is not reported as a full file, nor as remembered", async () => {
    installStubFetchRoutes({
      "GET supabase.test": { body: [] },
      "POST supabase.test": { status: 500, body: { message: "db down" } },
    });
    await expect(
      runTool(remember, { fact: "Dog is called Biscuit", about_them: false }, asSam()),
    ).rejects.toThrow();
  });
});

describe("update_memory_file, past the limit", () => {
  test("a batch whose result is over the limit saves nothing and hands back the file", async () => {
    const before = `# Memory\n${"- a fact worth keeping\n".repeat(340)}`;
    const db = installFakeSupabase({
      memory_files: [{ client_id: "u_sam", path: "MEMORY.md", content: before }],
    });
    expect(before.length).toBeLessThan(MAX_CORE_CHARS);
    const out = await runTool(
      updateMemoryFile,
      { path: "MEMORY.md", edits: [{ op: "add", text: "y".repeat(300) }] },
      asSam(),
    );
    expect(errorOf(out)).toContain(`over ${MAX_CORE_CHARS} characters`);
    expect(errorOf(out)).toContain("- a fact worth keeping");
    expect(db.tables.memory_files?.[0]?.content).toBe(before);
    expect(db.requests().filter((r) => r.startsWith("POST"))).toEqual([]);
  });
});

describe("search_memory, with odd queries and lines", () => {
  test("a query with no word of three letters is searched as said", () => {
    expect(anyOf("Al")).toBe("Al");
    expect(anyOf("a b")).toBe("a b");
  });

  test("a long line is cut; a line with nothing before it is shown alone", async () => {
    const long = `The plumber said ${"very ".repeat(80)}much`;
    const net = installStubFetchRoutes({
      "POST supabase.test": (req) =>
        req.pathname.endsWith("/rpc/search_memory")
          ? { body: [] }
          : {
              body: [
                { day: "memory/2026-11-20.md", role: "user", text: long, before: null },
                {
                  day: "memory/2026-11-21.md",
                  role: "assistant",
                  text: "Done.",
                  before: "Call him",
                  before_role: null,
                },
              ],
            },
    });
    const out = await runTool(searchMemory, { query: "plumber" }, asSam());
    const said = (out as { said: { line: string; just_before?: string }[] }).said;
    expect(said).toHaveLength(2);
    expect(said[0]).toEqual({
      day: "2026-11-20",
      line: `they said: ${long.replace(/\s+/g, " ").slice(0, 300)}…`,
    });
    expect(said[1]).toEqual({ day: "2026-11-21", line: "you said: Done." });
    for (const call of net.to("POST supabase.test")) {
      expect(JSON.parse(String(call.body))).toMatchObject({ p_client_id: "u_sam" });
    }
  });
});

describe("the session's opening context, at its edges", () => {
  test("their zone is named, and empty files or notes get no empty heading", () => {
    const text = renderContext({
      now: new Date("2026-09-28T18:00:00Z"),
      profile: { timezone: "America/New_York" },
      files: new Map([
        ["SOUL.md", "# Soul\n- Warm."],
        ["USER.md", "   "],
        ["memory/2026-09-27.md", "\n"],
      ]),
      recent: ["memory/2026-09-27.md", "memory/2026-09-26.md"],
      older: [],
    });
    expect(text).toContain("Mon, Sep 28, 2:00 PM (America/New_York, their time zone).");
    expect(text).toContain("### SOUL.md");
    expect(text).not.toContain("### USER.md");
    expect(text).not.toContain("### memory/");
  });

  test("a session with no page id reads only this user's rows and has no live location", async () => {
    const db = installFakeSupabase({
      profile: [
        ...profileRows("u_sam", { home_address: "1 Elm St" }),
        ...profileRows("u_kim", { home_address: "9 Oak Ave" }),
      ],
      memory_files: [
        { client_id: "u_kim", path: "MEMORY.md", content: "# Memory\n- Kim's secret\n" },
      ],
    });
    const out = await sessionContext(
      { sessionId: "s-edge", clientId: "u_sam", env, signal: new AbortController().signal },
      new Date("2026-09-28T18:00:00Z"),
    );
    expect(out.location).toBe("1 Elm St");
    expect(out.instructions).not.toContain("Kim's secret");
    expect(out.instructions).not.toContain("9 Oak Ave");
    for (const r of db.requests()) expect(r).toContain("client_id=eq.u_sam");
  });
});
