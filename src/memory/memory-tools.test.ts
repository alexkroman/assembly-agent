import { createToolContext, runTool } from "@alexkroman1/aai/testing";
import { installFakeSupabase, SUPABASE_ENV } from "../../test/helpers/supabase.ts";
import readMemoryFile from "../../tools/read_memory_file.ts";
import remember from "../../tools/remember.ts";
import updateMemoryFile from "../../tools/update_memory_file.ts";
import { DEFAULT_CONTENT, MAX_CORE_CHARS } from "./memory.ts";

// The three tools that touch memory mid-conversation. Each acts as the session's own
// user and refuses without one; none can reach a file outside the layout.

const env = SUPABASE_ENV;
const asSam = () => createToolContext({ clientId: "u_sam", env });
const anonymous = () => createToolContext({ env });
const file = (db: ReturnType<typeof installFakeSupabase>, path: string, client = "u_sam") =>
  db.tables.memory_files?.find((r) => r.path === path && r.client_id === client)?.content;

describe("remember", () => {
  test("adds a bullet to MEMORY.md, or to USER.md for a fact about them", async () => {
    const db = installFakeSupabase();
    expect(
      await runTool(
        remember,
        { fact: "The dog  is allergic to chicken", about_them: false },
        asSam(),
      ),
    ).toEqual({
      remembered: "The dog  is allergic to chicken",
      in: "MEMORY.md",
    });
    expect(file(db, "MEMORY.md")).toBe("# Memory\n- The dog is allergic to chicken\n");
    await runTool(remember, { fact: "I work night shifts", about_them: true }, asSam());
    expect(file(db, "USER.md")).toBe("# User\n- I work night shifts\n");
  });

  test("a full file: NOT saved, said so, with the file to make room in", async () => {
    const full = `# User\n${"- a fact worth keeping\n".repeat(347)}`;
    const db = installFakeSupabase({
      memory_files: [{ client_id: "u_sam", path: "USER.md", content: full }],
    });
    const out = await runTool(
      remember,
      { fact: "Sam's birthday is May 3", about_them: true },
      asSam(),
    );
    // Before: { remembered } while the fact was cut off the end. Now the model is told.
    expect(out).not.toHaveProperty("remembered");
    const error = String((out as { error?: unknown }).error);
    expect(error).toContain("NOT saved");
    expect(error).toContain("update_memory_file");
    expect(error).toContain("- a fact worth keeping");
    expect(file(db, "USER.md")).toBe(full);
  });

  test("refuses without a signed-in session, and writes nothing", async () => {
    const db = installFakeSupabase();
    expect(
      await runTool(remember, { fact: "something", about_them: false }, anonymous()),
    ).toHaveProperty("error");
    expect(db.requests()).toEqual([]);
  });
});

describe("read_memory_file", () => {
  test("reads one of the user's notes, without its markers", async () => {
    const db = installFakeSupabase({
      memory_files: [
        {
          client_id: "u_sam",
          path: "memory/2026-11-03.md",
          content: "# 2026-11-03\n<!-- session:s1 -->\n- Booked the vet.\n<!-- /session -->\n",
        },
        { client_id: "u_kim", path: "memory/2026-11-04.md", content: "# Kim's day\n" },
      ],
    });
    expect(await runTool(readMemoryFile, { path: "memory/2026-11-03.md" }, asSam())).toEqual({
      path: "memory/2026-11-03.md",
      content: "# 2026-11-03\n- Booked the vet.",
    });
    // Another user's note is not there for this one.
    expect(await runTool(readMemoryFile, { path: "memory/2026-11-04.md" }, asSam())).toHaveProperty(
      "error",
    );
    for (const r of db.requests()) expect(r).toContain("client_id=eq.u_sam");
  });

  test("an unwritten root file reads as its default", async () => {
    installFakeSupabase();
    expect(await runTool(readMemoryFile, { path: "SOUL.md" }, asSam())).toEqual({
      path: "SOUL.md",
      content: DEFAULT_CONTENT["SOUL.md"].trim(),
    });
  });

  test("refuses a path outside the layout, and an anonymous session", async () => {
    const db = installFakeSupabase();
    expect(await runTool(readMemoryFile, { path: "../secrets.md" }, asSam())).toHaveProperty(
      "error",
    );
    expect(await runTool(readMemoryFile, { path: "MEMORY.md" }, anonymous())).toHaveProperty(
      "error",
    );
    expect(db.requests()).toEqual([]);
  });
});

describe("update_memory_file", () => {
  const seeded = (content: string, path = "MEMORY.md") =>
    installFakeSupabase({ memory_files: [{ client_id: "u_sam", path, content }] });

  test("replaces quoted text in a root file, leaving the rest as it is", async () => {
    const db = installFakeSupabase();
    const out = await runTool(
      updateMemoryFile,
      {
        path: "IDENTITY.md",
        edits: [
          {
            op: "replace",
            old: "(none yet; ask them what they'd like to call you)",
            new: "Juniper",
          },
        ],
      },
      asSam(),
    );
    expect(out).toMatchObject({ saved: "IDENTITY.md" });
    expect(file(db, "IDENTITY.md")).toBe(
      DEFAULT_CONTENT["IDENTITY.md"].replace(
        "(none yet; ask them what they'd like to call you)",
        "Juniper",
      ),
    );
  });

  test("edits the file as it is now, so a fact remembered this session survives", async () => {
    const db = seeded("# Memory\n- Hates cilantro\n");
    await runTool(remember, { fact: "Dog is called Biscuit", about_them: false }, asSam());
    await runTool(
      updateMemoryFile,
      { path: "MEMORY.md", edits: [{ op: "remove", old: "cilantro" }] },
      asSam(),
    );
    expect(file(db, "MEMORY.md")).toBe("# Memory\n- Dog is called Biscuit\n");
  });

  test("makes room and adds in one call: the limit counts only the result", async () => {
    const line = "- a fact worth keeping, said at some length\n";
    const full = `# Memory\n${line.repeat(Math.floor(MAX_CORE_CHARS / line.length) - 1)}- old long line ${"x".repeat(40)}\n`;
    const db = seeded(full);
    const out = await runTool(
      updateMemoryFile,
      {
        path: "MEMORY.md",
        edits: [
          { op: "remove", old: "old long line" },
          { op: "add", text: "Sam's birthday is May 3" },
        ],
      },
      asSam(),
    );
    expect(out).toMatchObject({ saved: "MEMORY.md" });
    expect(file(db, "MEMORY.md")).not.toContain("old long line");
    expect(file(db, "MEMORY.md")).toMatch(/- Sam's birthday is May 3\n$/);
  });

  test("an edit that can't apply saves nothing, and hands back the file", async () => {
    const before = "# Memory\n- Likes tea\n- Likes tea cakes\n";
    const db = seeded(before);
    for (const edits of [
      [
        { op: "add", text: "New fact" },
        { op: "remove", old: "coffee" },
      ],
      [{ op: "replace", old: "Likes tea", new: "Likes coffee" }],
      [
        { op: "remove", old: "Likes tea\n- Likes tea cakes" },
        { op: "remove", old: "# Memory" },
      ],
    ] as const) {
      const out = await runTool(
        updateMemoryFile,
        { path: "MEMORY.md", edits: [...edits] },
        asSam(),
      );
      expect(String((out as { error?: unknown }).error)).toContain("Nothing saved");
      expect(String((out as { error?: unknown }).error)).toContain("- Likes tea cakes");
    }
    expect(file(db, "MEMORY.md")).toBe(before);
  });

  test("won't touch a daily note, or act without a user", async () => {
    const db = installFakeSupabase();
    expect(
      await runTool(
        updateMemoryFile,
        { path: "memory/2026-11-03.md", edits: [{ op: "add", text: "x" }] } as never,
        asSam(),
      ),
    ).toHaveProperty("error");
    expect(
      await runTool(
        updateMemoryFile,
        { path: "SOUL.md", edits: [{ op: "add", text: "x" }] },
        anonymous(),
      ),
    ).toHaveProperty("error");
    expect(db.tables.memory_files ?? []).toEqual([]);
  });
});
