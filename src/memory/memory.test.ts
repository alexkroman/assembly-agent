import { installFakeSupabase, SUPABASE_ENV } from "../../test/helpers/supabase.ts";
import { owned } from "../profile.ts";
import {
  type AppendFullError,
  appendLine,
  DEFAULT_CONTENT,
  dailyNotePaths,
  dailyPath,
  deleteFile,
  isMemoryPath,
  listFiles,
  MemoryFullError,
  MemoryPathError,
  readable,
  readFile,
  readFiles,
  sessionSection,
  usage,
  withSessionSection,
  writeFile,
} from "./memory.ts";

// The Markdown memory (memory.ts): which paths exist, how a conversation's section of its
// day's note is kept, and that every read and write is ONE user's.

const sam = owned({ env: SUPABASE_ENV }, "u_sam");
const kim = owned({ env: SUPABASE_ENV }, "u_kim");

describe("paths", () => {
  test("the five root files and dated daily notes, nothing else", () => {
    for (const p of [
      "SOUL.md",
      "IDENTITY.md",
      "USER.md",
      "MEMORY.md",
      "NOTIFICATIONS.md",
      "memory/2026-12-01.md",
    ]) {
      expect(isMemoryPath(p), p).toBe(true);
    }
    for (const p of [
      "../x",
      "memory/../SOUL.md",
      "foo.md",
      "soul.md",
      "/SOUL.md",
      "memory/2026-12-01.md/../../x",
      "memory/notes.md",
      "memory/2026-1-1.md",
      "AGENTS.md",
      "",
    ]) {
      expect(isMemoryPath(p), p).toBe(false);
    }
  });

  test("a day's note is memory/YYYY-MM-DD.md in the zone asked for", () => {
    const at = new Date("2026-12-01T03:00:00Z");
    expect(dailyPath(at, "UTC")).toBe("memory/2026-12-01.md");
    expect(dailyPath(at, "America/Los_Angeles")).toBe("memory/2026-11-30.md");
  });
});

describe("a conversation's section of its note", () => {
  test("is appended once, then replaced in place, leaving the rest alone", () => {
    let note = "# 2026-12-01\n\nMy own line.\n";
    note = withSessionSection(note, "s1", "### 09:00\n- Asked about pollen.");
    note = withSessionSection(note, "s2", "### 10:00\n- Set a timer.");
    note = withSessionSection(note, "s1", "### 09:00\n- Asked about pollen and rain.");
    expect(sessionSection(note, "s1")).toBe("### 09:00\n- Asked about pollen and rain.");
    expect(sessionSection(note, "s2")).toBe("### 10:00\n- Set a timer.");
    expect(note.match(/session:s1/g)).toHaveLength(1);
    expect(note).toContain("My own line.");
    expect(note.indexOf("session:s1")).toBeLessThan(note.indexOf("session:s2"));
  });

  test("an unknown session has no section", () => {
    expect(sessionSection("# day\n", "s9")).toBeUndefined();
  });

  test("the markers never reach the model", () => {
    const note = withSessionSection("# 2026-12-01\n", "s1", "### 09:00\n- Hi.");
    expect(readable(note)).toBe("# 2026-12-01\n\n### 09:00\n- Hi.");
    expect(readable(note)).not.toContain("<!--");
  });
});

describe("the files", () => {
  test("an unwritten root file reads as its default; an unwritten note doesn't exist", async () => {
    installFakeSupabase();
    expect((await readFile(sam, "SOUL.md"))?.content).toBe(DEFAULT_CONTENT["SOUL.md"]);
    expect(await readFile(sam, "memory/2026-12-01.md")).toBeUndefined();
    expect(await readFile(sam, "../etc/passwd")).toBeUndefined();
  });

  test("written, read back, listed root files first, and deleted back to the default", async () => {
    installFakeSupabase();
    await writeFile(sam, "MEMORY.md", "# Memory\n\n- Likes tea\n");
    await writeFile(sam, "memory/2026-11-30.md", "# 2026-11-30\n");
    await writeFile(sam, "memory/2026-12-01.md", "# 2026-12-01\n");
    expect((await readFile(sam, "MEMORY.md"))?.content).toBe("# Memory\n\n- Likes tea\n");
    const list = await listFiles(sam);
    expect(list.map((f) => f.path)).toEqual([
      "SOUL.md",
      "IDENTITY.md",
      "USER.md",
      "MEMORY.md",
      "NOTIFICATIONS.md",
      "memory/2026-12-01.md",
      "memory/2026-11-30.md",
    ]);
    expect(list.find((f) => f.path === "MEMORY.md")?.updated_at).not.toBeNull();
    expect(list.find((f) => f.path === "SOUL.md")?.updated_at).toBeNull();
    expect(await dailyNotePaths(sam)).toEqual(["memory/2026-12-01.md", "memory/2026-11-30.md"]);
    await deleteFile(sam, "MEMORY.md");
    expect((await readFile(sam, "MEMORY.md"))?.content).toBe(DEFAULT_CONTENT["MEMORY.md"]);
  });

  test("a path outside the layout is refused before anything is sent", async () => {
    const db = installFakeSupabase();
    await expect(writeFile(sam, "notes.md", "x")).rejects.toBeInstanceOf(MemoryPathError);
    await expect(deleteFile(sam, "memory/../SOUL.md")).rejects.toBeInstanceOf(MemoryPathError);
    expect(db.requests()).toEqual([]);
  });

  test("a write past the limit is refused and saves nothing (never cut)", async () => {
    const db = installFakeSupabase();
    await expect(writeFile(sam, "MEMORY.md", "x".repeat(9000))).rejects.toBeInstanceOf(
      MemoryFullError,
    );
    expect(db.tables.memory_files ?? []).toEqual([]);
    // Exactly at the limit, with the trailing newline every writer adds, still fits.
    await writeFile(sam, "MEMORY.md", `${"x".repeat(8000)}\n`);
    expect(db.tables.memory_files).toHaveLength(1);
  });

  test("appendLine to a full file throws with the file as it is, and the file is unchanged", async () => {
    const full = `# User\n${"- a fact worth keeping\n".repeat(347)}`;
    const db = installFakeSupabase({
      memory_files: [{ client_id: "u_sam", path: "USER.md", content: full }],
    });
    const err = await appendLine(sam, "USER.md", "- the newest fact").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MemoryFullError);
    expect((err as AppendFullError).current).toBe(full);
    expect(db.tables.memory_files?.[0]?.content).toBe(full);
  });

  test("usage says how full a file is", () => {
    expect(usage("MEMORY.md", `${"x".repeat(2000)}\n`)).toBe("25% full, 2,000 of 8,000 characters");
  });

  test("appendLine adds a bullet after the default of an unwritten file", async () => {
    installFakeSupabase();
    await appendLine(sam, "USER.md", "- Works nights");
    expect((await readFile(sam, "USER.md"))?.content).toBe("# User\n- Works nights\n");
  });

  test("readFiles fills unwritten root files with their defaults", async () => {
    installFakeSupabase();
    await writeFile(sam, "USER.md", "# User\n\n- Sam\n");
    const files = await readFiles(sam, ["USER.md", "SOUL.md", "memory/2026-12-01.md", "../x"]);
    expect(files.get("USER.md")).toBe("# User\n\n- Sam\n");
    expect(files.get("SOUL.md")).toBe(DEFAULT_CONTENT["SOUL.md"]);
    expect(files.has("memory/2026-12-01.md")).toBe(false);
    expect(files.has("../x")).toBe(false);
  });
});

describe("one user's memory is theirs alone", () => {
  test("every request names the user, and another user's files are never seen", async () => {
    const db = installFakeSupabase();
    await writeFile(kim, "MEMORY.md", "# Memory\n\n- Kim's secret\n");
    await writeFile(kim, "memory/2026-12-01.md", "# kim's day\n");
    await writeFile(sam, "MEMORY.md", "# Memory\n\n- Sam's fact\n");

    expect((await readFile(sam, "MEMORY.md"))?.content).not.toContain("Kim");
    expect(await readFile(sam, "memory/2026-12-01.md")).toBeUndefined();
    expect(await dailyNotePaths(sam)).toEqual([]);
    const files = await readFiles(sam, ["MEMORY.md", "memory/2026-12-01.md"]);
    expect([...files.values()].join("\n")).not.toContain("Kim");
    expect((await listFiles(sam)).map((f) => f.path)).not.toContain("memory/2026-12-01.md");
    await deleteFile(sam, "MEMORY.md");
    expect((await readFile(kim, "MEMORY.md"))?.content).toContain("Kim's secret");

    // Reads and deletes filter by client_id; writes carry it in the row.
    for (const r of db.requests()) {
      if (r.startsWith("POST")) continue;
      expect(r, r).toMatch(/client_id=eq\.u_(sam|kim)/);
    }
    for (const row of db.tables.memory_files ?? []) expect(row.client_id).toMatch(/^u_(sam|kim)$/);
  });
});
