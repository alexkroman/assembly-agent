import { createToolContext, runTool } from "@alexkroman1/aai/testing";
import { installStubWorkflows } from "@alexkroman1/aai/testing/vitest";
import { describe, expect, test } from "vitest";
import { isMemoryPath, listFiles, maxChars } from "#src/memory/memory.ts";
import { owned } from "#src/profile.ts";
import { artifact } from "#src/shared.ts";
import { installFakeSupabase, SUPABASE_ENV } from "#test/helpers/supabase.ts";
import createArtifact from "../../tools/create_artifact.ts";
import deleteArtifactTool from "../../tools/delete_artifact.ts";
import editArtifact from "../../tools/edit_artifact.ts";
import listArtifactsTool from "../../tools/list_artifacts.ts";
import {
  type ArtifactEntry,
  artifactPath,
  artifactSlug,
  asMarkdown,
  findArtifact,
  freePath,
  listArtifacts,
  MAX_ARTIFACT_CHARS,
  titleOf,
} from "./artifacts.ts";

// Artifacts (artifacts.ts) are Markdown memory files under artifacts/: listed by title,
// found by what they're called, and written, changed, listed and deleted by four tools
// that reach only the signed-in user's files.

const env = SUPABASE_ENV;
const sam = owned({ env }, "u_sam");

const file = (path: string, content: string, client = "u_sam") => ({
  client_id: client,
  path,
  content,
  updated_at: "2026-12-01T10:00:00Z",
});
const filesOf = (db: ReturnType<typeof installFakeSupabase>, client = "u_sam") =>
  (db.tables.memory_files ?? []).filter((r) => r.client_id === client).map((r) => r.path);

describe("paths and files", () => {
  test("an artifact is a memory file of its own directory, with a daily note's limit", () => {
    expect(isMemoryPath("artifacts/packing-list.md")).toBe(true);
    expect(isMemoryPath("artifacts/Packing.md")).toBe(false);
    expect(isMemoryPath("artifacts/x.html")).toBe(false);
    expect(maxChars("artifacts/packing-list.md")).toBe(MAX_ARTIFACT_CHARS);
  });

  test("a path from a name: plain letters and digits, accents folded, capped, never taken", () => {
    expect(artifactSlug("Kyoto Trip Plan!")).toBe("kyoto-trip-plan");
    expect(artifactSlug("  Café — Menu  ")).toBe("cafe-menu");
    expect(artifactSlug("!!!")).toBeUndefined();
    expect(artifactSlug(`${"a".repeat(39)} b`)).toBe("a".repeat(39));
    expect(freePath("list", [])).toBe("artifacts/list.md");
    expect(freePath("list", ["artifacts/list.md", "artifacts/list-2.md"])).toBe(
      "artifacts/list-3.md",
    );
    expect(artifactPath("x")).toBe("artifacts/x.md");
  });

  test("the writer's reply becomes the file: fence dropped, a title added when missing", () => {
    expect(asMarkdown("```markdown\n# Packing\n\n- socks\n```", "P")).toBe(
      "# Packing\n\n- socks\n",
    );
    expect(asMarkdown("- socks", "Packing List")).toBe("# Packing List\n\n- socks\n");
    expect(() => asMarkdown("  ", "T")).toThrow("wrote nothing");
    expect(() => asMarkdown("x".repeat(MAX_ARTIFACT_CHARS + 1), "T")).toThrow("longer");
    expect(titleOf("intro\n# Title \n")).toBe("Title");
    expect(titleOf("#  \n")).toBeUndefined();
  });

  test("the one meant: its path or slug, its title, then a title holding the words", () => {
    const entry = (path: string, name: string): ArtifactEntry => ({
      path,
      name,
      updated_at: "",
      chars: 1,
    });
    const all = [
      entry("artifacts/packing-list.md", "Lisbon Packing"),
      entry("artifacts/trip-plan.md", "Trip Plan"),
    ];
    expect(findArtifact(all, "artifacts/trip-plan.md")?.name).toBe("Trip Plan");
    expect(findArtifact(all, "packing-list")?.name).toBe("Lisbon Packing");
    expect(findArtifact(all, "Packing List.md")?.name).toBe("Lisbon Packing");
    expect(findArtifact(all, "trip plan")?.path).toBe("artifacts/trip-plan.md");
    expect(findArtifact(all, "lisbon")?.path).toBe("artifacts/packing-list.md");
    expect(findArtifact(all, "budget")).toBeUndefined();
    expect(findArtifact(all, "!!")).toBeUndefined();
  });
});

describe("listing", () => {
  test("only this user's artifacts, by title (else file name), beside the memory files", async () => {
    installFakeSupabase({
      memory_files: [
        file("artifacts/trip-plan.md", "# Trip Plan\n\n- Day 1\n"),
        file("artifacts/notes.md", "no title here\n"),
        file("routines/booking.md", "# Booking\n"),
        file("artifacts/kims.md", "# Kim's\n", "u_kim"),
      ],
    });
    expect(await listArtifacts(sam)).toEqual([
      { path: "artifacts/notes.md", name: "notes", updated_at: expect.any(String), chars: 14 },
      {
        path: "artifacts/trip-plan.md",
        name: "Trip Plan",
        updated_at: expect.any(String),
        chars: 21,
      },
    ]);
    // The Memory page lists them in their own directory, after the routines.
    const paths = (await listFiles(sam)).map((f) => f.path);
    expect(paths.slice(-3)).toEqual([
      "routines/booking.md",
      "artifacts/notes.md",
      "artifacts/trip-plan.md",
    ]);
  });
});

describe("the tools", () => {
  const ctxFor = (clientId?: string) => {
    const workflows = installStubWorkflows({ runId: "wrun_1" });
    const ctx = createToolContext({ env, workflows, ...(clientId ? { clientId } : {}) });
    return { ctx, workflows };
  };

  test("create_artifact starts the writing run, keyed by the user; it needs a user", async () => {
    const { ctx, workflows } = ctxFor("u_sam");
    const request = "a packing list for a week in Lisbon";
    const out = await runTool(createArtifact, { name: "Packing List", request }, ctx);
    expect(out).toMatchObject({ writing: "Packing List" });
    expect(workflows.start).toHaveBeenCalledExactlyOnceWith(
      artifact,
      { clientId: "u_sam", name: "Packing List", request },
      { key: "u_sam", label: "Writing: Packing List" },
    );
    const anon = ctxFor();
    expect(await runTool(createArtifact, { name: "X y", request: "abc" }, anon.ctx)).toMatchObject({
      error: expect.any(String),
    });
    expect(anon.workflows.start).not.toHaveBeenCalled();
  });

  test("edit_artifact starts a change to the one they named; an unknown one is said so", async () => {
    installFakeSupabase({ memory_files: [file("artifacts/trip-plan.md", "# Trip Plan\n")] });
    const { ctx, workflows } = ctxFor("u_sam");
    expect(
      await runTool(editArtifact, { artifact: "trip plan", change: "add a day in Osaka" }, ctx),
    ).toMatchObject({ changing: "Trip Plan" });
    expect(workflows.start).toHaveBeenCalledWith(
      artifact,
      { clientId: "u_sam", path: "artifacts/trip-plan.md", request: "add a day in Osaka" },
      { key: "u_sam", label: "Changing: Trip Plan" },
    );
    expect(await runTool(editArtifact, { artifact: "budget", change: "more" }, ctx)).toEqual({
      error: expect.stringContaining("no artifact called"),
    });
    expect(workflows.start).toHaveBeenCalledOnce();
    expect(
      await runTool(editArtifact, { artifact: "x", change: "abc" }, ctxFor().ctx),
    ).toMatchObject({ error: expect.any(String) });
  });

  test("list_artifacts lists theirs by name and path; nobody signed in, none", async () => {
    installFakeSupabase({
      memory_files: [
        file("artifacts/trip-plan.md", "# Trip Plan\n"),
        file("artifacts/kims.md", "# Kim's\n", "u_kim"),
      ],
    });
    expect(await runTool(listArtifactsTool, {}, ctxFor("u_sam").ctx)).toEqual({
      artifacts: [
        { name: "Trip Plan", path: "artifacts/trip-plan.md", updated: "2026-12-01T10:00:00Z" },
      ],
    });
    expect(await runTool(listArtifactsTool, {}, ctxFor().ctx)).toEqual({ artifacts: [] });
  });

  test("delete_artifact deletes the one they named, theirs only", async () => {
    const db = installFakeSupabase({
      memory_files: [
        file("artifacts/trip-plan.md", "# Trip Plan\n"),
        file("MEMORY.md", "# Memory\n"),
        file("artifacts/trip-plan.md", "# Trip Plan\n", "u_kim"),
      ],
    });
    const { ctx } = ctxFor("u_sam");
    expect(await runTool(deleteArtifactTool, { artifact: "Trip Plan" }, ctx)).toEqual({
      deleted: "Trip Plan",
    });
    expect(filesOf(db)).toEqual(["MEMORY.md"]);
    expect(filesOf(db, "u_kim")).toEqual(["artifacts/trip-plan.md"]);
    expect(await runTool(deleteArtifactTool, { artifact: "Trip Plan" }, ctx)).toEqual({
      error: expect.stringContaining("no artifact called"),
    });
    expect(await runTool(deleteArtifactTool, { artifact: "x" }, ctxFor().ctx)).toMatchObject({
      error: expect.any(String),
    });
  });
});
