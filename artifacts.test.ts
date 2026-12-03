import { createRouteContext, createToolContext, runTool } from "@alexkroman1/aai/testing";
import { installStubWorkflows } from "@alexkroman1/aai/testing/vitest";
import { describe, expect, test } from "vitest";
import {
  type ArtifactEntry,
  addArtifact,
  artifactSlug,
  asFile,
  claimForEdit,
  deleteArtifact,
  extensionFor,
  findArtifact,
  freeSlug,
  isArtifactSlug,
  MAX_ARTIFACT_CHARS,
  MAX_ARTIFACTS,
  MAX_REQUEST_CHARS,
  markFailed,
  readArtifact,
  saveBuilt,
} from "./artifacts.ts";
import { owned } from "./profile.ts";
import { artifact } from "./shared.ts";
import { callRoute } from "./test-routes.ts";
import { installFakeSupabase, SUPABASE_ENV } from "./test-supabase.ts";
import createArtifact from "./tools/create_artifact.ts";
import deleteArtifactTool from "./tools/delete_artifact.ts";
import editArtifact from "./tools/edit_artifact.ts";
import listArtifactsTool from "./tools/list_artifacts.ts";

// Artifacts (artifacts.ts) and the four tools and two routes over them: every row is one
// user's, named by a slug of its own; a build is claimed one at a time; and nothing one
// user asks for reaches another's.

const env = SUPABASE_ENV;
const sam = owned({ env }, "u_sam");

type Row = Record<string, unknown>;
const row = (over: Row = {}): Row => ({
  client_id: "u_sam",
  slug: "trip-planner",
  kind: "page",
  extension: "html",
  name: "Trip Planner",
  request: "make me a trip planner",
  status: "ready",
  content: "<html></html>\n",
  error: null,
  updated_at: "2026-12-01T10:00:00Z",
  ...over,
});
const rowsOf = (db: ReturnType<typeof installFakeSupabase>, client = "u_sam") =>
  (db.tables.artifacts ?? []).filter((r) => r.client_id === client);

describe("names and files", () => {
  test("a slug from a name: plain letters and digits, accents folded, capped", () => {
    expect(artifactSlug("Kyoto Trip Planner!")).toBe("kyoto-trip-planner");
    expect(artifactSlug("  Café — Menu  ")).toBe("cafe-menu");
    expect(artifactSlug("!!!")).toBeUndefined();
    const long = artifactSlug(`${"a".repeat(39)} b`);
    expect(long).toBe("a".repeat(39));
    expect(isArtifactSlug("trip-planner")).toBe(true);
    expect(isArtifactSlug("../x")).toBe(false);
  });

  test("a taken slug gets the next free number", () => {
    expect(freeSlug("list", [])).toBe("list");
    expect(freeSlug("list", ["list", "list-2"])).toBe("list-3");
  });

  test("the extension is the kind's, or for other the one asked for, never HTML", () => {
    expect(extensionFor("page")).toBe("html");
    expect(extensionFor("document")).toBe("html");
    expect(extensionFor("markdown")).toBe("md");
    expect(extensionFor("spreadsheet", "xlsx")).toBe("csv");
    expect(extensionFor("other", ".ICS")).toBe("ics");
    expect(extensionFor("other", "html")).toBeUndefined();
    expect(extensionFor("other", "a b")).toBeUndefined();
    expect(extensionFor("other")).toBeUndefined();
  });

  test("the builder's reply becomes the file: fence dropped, a fragment made a document", () => {
    expect(asFile("csv", "```csv\na,b\n1,2\n```", "T")).toBe("a,b\n1,2\n");
    const page = asFile("html", "<h1>Hi</h1>", 'Tom & "Jerry"');
    expect(page).toContain("<!doctype html>");
    expect(page).toContain("<title>Tom &#38; &#34;Jerry&#34;</title>");
    expect(page).toContain("<body><h1>Hi</h1></body>");
    const whole = "<!doctype html><html lang=en><body>x</body></html>";
    expect(asFile("html", whole, "T")).toBe(`${whole}\n`);
    expect(() => asFile("md", "  ", "T")).toThrow("wrote nothing");
    expect(() => asFile("txt", "x".repeat(MAX_ARTIFACT_CHARS + 1), "T")).toThrow("longer");
  });

  test("the one meant: its slug, its name, then a name holding the words", () => {
    const entry = (slug: string, name: string): ArtifactEntry => ({
      slug,
      name,
      kind: "page",
      extension: "html",
      status: "ready",
      error: null,
      updated_at: "2026-12-01T10:00:00Z",
    });
    const all = [entry("packing-list", "Packing List"), entry("trip-planner", "Trip Planner")];
    expect(findArtifact(all, "trip-planner")?.name).toBe("Trip Planner");
    expect(findArtifact(all, "Packing List")?.slug).toBe("packing-list");
    expect(findArtifact(all, "the packing")).toBeUndefined();
    expect(findArtifact(all, "packing")?.slug).toBe("packing-list");
    expect(findArtifact(all, "budget")).toBeUndefined();
  });
});

describe("the store", () => {
  test("a new one is saved building under a free slug, for this user only", async () => {
    const db = installFakeSupabase({
      artifacts: [row({ slug: "trip-planner" }), row({ client_id: "u_kim", slug: "x" })],
    });
    const added = await addArtifact(sam, {
      name: "  Trip Planner  ",
      kind: "page",
      extension: "html",
      request: "r".repeat(MAX_REQUEST_CHARS + 10),
    });
    expect(added).toEqual({ slug: "trip-planner-2" });
    const saved = rowsOf(db).find((r) => r.slug === "trip-planner-2");
    expect(saved).toMatchObject({ name: "Trip Planner", status: "building" });
    expect(String(saved?.request)).toHaveLength(MAX_REQUEST_CHARS);
    expect(
      db.requests().every((r) => r.includes("client_id=eq.u_sam") || r === "POST /artifacts"),
    ).toBe(true);
  });

  test("a name with nothing usable, or a full shelf, saves nothing", async () => {
    const full = Array.from({ length: MAX_ARTIFACTS }, (_, i) => row({ slug: `a-${i}` }));
    const db = installFakeSupabase({ artifacts: full });
    const new_ = { kind: "page" as const, extension: "html", request: "x" };
    expect(await addArtifact(sam, { ...new_, name: "!!" })).toEqual({
      error: expect.stringContaining("letters or numbers"),
    });
    expect(await addArtifact(sam, { ...new_, name: "One more" })).toEqual({
      error: expect.stringContaining("deleted first"),
    });
    expect(rowsOf(db)).toHaveLength(MAX_ARTIFACTS);
  });

  test("reads, saves, fails and deletes reach only this user's row", async () => {
    const db = installFakeSupabase({
      artifacts: [row({ status: "building" }), row({ client_id: "u_kim" })],
    });
    expect(await readArtifact(sam, "../etc")).toBeUndefined();
    expect((await readArtifact(sam, "trip-planner"))?.request).toBe("make me a trip planner");
    expect(await saveBuilt(sam, "trip-planner", "new\n")).toBe(true);
    expect(rowsOf(db)[0]).toMatchObject({ status: "ready", content: "new\n", error: null });
    await markFailed(sam, "trip-planner", "x".repeat(400));
    expect(rowsOf(db)[0]).toMatchObject({ status: "failed", content: "new\n" });
    expect(String(rowsOf(db)[0]?.error)).toHaveLength(300);
    expect(await saveBuilt(sam, "gone", "x")).toBe(false);
    expect(await deleteArtifact(sam, "../x")).toBe(false);
    expect(await deleteArtifact(sam, "trip-planner")).toBe(true);
    expect(await deleteArtifact(sam, "trip-planner")).toBe(false);
    expect(rowsOf(db)).toEqual([]);
    expect(rowsOf(db, "u_kim")).toHaveLength(1);
  });

  test("an edit is claimed once: the change is added to the request; a building one waits", async () => {
    const db = installFakeSupabase({ artifacts: [row({ status: "failed", error: "boom" })] });
    expect(await claimForEdit(sam, "trip-planner", "add a budget")).toBe(true);
    expect(rowsOf(db)[0]).toMatchObject({
      status: "building",
      error: null,
      request: "make me a trip planner\n\nThen: add a budget",
    });
    expect(await claimForEdit(sam, "trip-planner", "again")).toBe(false);
    expect(await claimForEdit(sam, "nothing", "x")).toBe(false);
  });

  test("a long history keeps its newest changes", async () => {
    const db = installFakeSupabase({
      artifacts: [row({ request: "a".repeat(MAX_REQUEST_CHARS) })],
    });
    await claimForEdit(sam, "trip-planner", "the newest");
    const request = String(rowsOf(db)[0]?.request);
    expect(request).toHaveLength(MAX_REQUEST_CHARS);
    expect(request.endsWith("Then: the newest")).toBe(true);
  });

  test("a claim lost to another between the read and the write says so", async () => {
    const db = installFakeSupabase({ artifacts: [row()] }, [
      (req) => (req.method === "PATCH" ? { status: 200, body: [] } : undefined),
    ]);
    expect(await claimForEdit(sam, "trip-planner", "x")).toBe(false);
    expect(rowsOf(db)[0]?.status).toBe("ready");
  });
});

describe("the tools", () => {
  const ctxFor = (clientId?: string) => {
    const workflows = installStubWorkflows({ runId: "wrun_1" });
    const ctx = createToolContext({ env, workflows, ...(clientId ? { clientId } : {}) });
    return { ctx, workflows };
  };

  test("create_artifact saves it building and starts its run, keyed by the user", async () => {
    const db = installFakeSupabase({ artifacts: [] });
    const { ctx, workflows } = ctxFor("u_sam");
    const out = await runTool(
      createArtifact,
      { kind: "spreadsheet", name: "Quotes", request: "a table of the three quotes" },
      ctx,
    );
    expect(out).toMatchObject({ building: true, slug: "quotes" });
    expect(rowsOf(db)[0]).toMatchObject({ kind: "spreadsheet", extension: "csv" });
    expect(workflows.start).toHaveBeenCalledExactlyOnceWith(
      artifact,
      { clientId: "u_sam", slug: "quotes" },
      { key: "u_sam", label: "Building: Quotes" },
    );
  });

  test("create_artifact: other needs an extension, a full shelf refuses, and it needs a user", async () => {
    installFakeSupabase({
      artifacts: Array.from({ length: MAX_ARTIFACTS }, (_, i) => row({ slug: `a-${i}` })),
    });
    const { ctx, workflows } = ctxFor("u_sam");
    const base = { name: "Cal", request: "an ics of my shifts" };
    expect(await runTool(createArtifact, { ...base, kind: "other" }, ctx)).toEqual({
      error: expect.stringContaining("extension"),
    });
    expect(
      await runTool(createArtifact, { ...base, kind: "other", extension: "ics" }, ctx),
    ).toEqual({ error: expect.stringContaining("deleted first") });
    expect(workflows.start).not.toHaveBeenCalled();
    const anon = ctxFor();
    expect(await runTool(createArtifact, { ...base, kind: "page" }, anon.ctx)).toMatchObject({
      error: expect.any(String),
    });
  });

  test("edit_artifact claims the one they named and starts an edit run", async () => {
    const db = installFakeSupabase({ artifacts: [row()] });
    const { ctx, workflows } = ctxFor("u_sam");
    const out = await runTool(
      editArtifact,
      { artifact: "trip planner", change: "add a day in Osaka" },
      ctx,
    );
    expect(out).toMatchObject({ changing: "Trip Planner" });
    expect(rowsOf(db)[0]?.status).toBe("building");
    expect(workflows.start).toHaveBeenCalledWith(
      artifact,
      { clientId: "u_sam", slug: "trip-planner", edit: true },
      { key: "u_sam", label: "Changing: Trip Planner" },
    );
    // A second change while that one builds waits; an unknown one is said so.
    expect(await runTool(editArtifact, { artifact: "trip-planner", change: "more" }, ctx)).toEqual({
      error: expect.stringContaining("still being built"),
    });
    expect(await runTool(editArtifact, { artifact: "budget", change: "more" }, ctx)).toEqual({
      error: expect.stringContaining("no artifact called"),
    });
    expect(workflows.start).toHaveBeenCalledOnce();
    expect(
      await runTool(editArtifact, { artifact: "x", change: "abc" }, ctxFor().ctx),
    ).toMatchObject({ error: expect.any(String) });
  });

  test("list_artifacts lists theirs, a failure with its reason; nobody signed in, none", async () => {
    installFakeSupabase({
      artifacts: [
        row({ updated_at: "2026-12-01T10:00:00Z" }),
        row({
          slug: "cal",
          kind: "other",
          extension: "ics",
          name: "Cal",
          status: "failed",
          error: "no",
          updated_at: "2026-12-02T10:00:00Z",
        }),
        row({ client_id: "u_kim", slug: "kims" }),
      ],
    });
    const out = await runTool(listArtifactsTool, {}, ctxFor("u_sam").ctx);
    expect(out).toEqual({
      artifacts: [
        {
          name: "Cal",
          slug: "cal",
          kind: "other",
          file: "cal.ics",
          status: "failed",
          error: "no",
          updated: "2026-12-02T10:00:00Z",
        },
        {
          name: "Trip Planner",
          slug: "trip-planner",
          kind: "page",
          file: "trip-planner.html",
          status: "ready",
          updated: "2026-12-01T10:00:00Z",
        },
      ],
    });
    expect(await runTool(listArtifactsTool, {}, ctxFor().ctx)).toEqual({ artifacts: [] });
  });

  test("delete_artifact deletes the one they named, theirs only", async () => {
    const db = installFakeSupabase({ artifacts: [row(), row({ client_id: "u_kim" })] });
    const { ctx } = ctxFor("u_sam");
    expect(await runTool(deleteArtifactTool, { artifact: "Trip Planner" }, ctx)).toEqual({
      deleted: "Trip Planner",
    });
    expect(rowsOf(db)).toEqual([]);
    expect(rowsOf(db, "u_kim")).toHaveLength(1);
    expect(await runTool(deleteArtifactTool, { artifact: "Trip Planner" }, ctx)).toEqual({
      error: expect.stringContaining("no artifact called"),
    });
    expect(await runTool(deleteArtifactTool, { artifact: "x" }, ctxFor().ctx)).toMatchObject({
      error: expect.any(String),
    });
  });
});

describe("the page's routes", () => {
  const ctx = createRouteContext({ env });

  test("GET /artifacts lists the signed-in user's, without content", async () => {
    installFakeSupabase({ artifacts: [row(), row({ client_id: "u_kim", slug: "kims" })] });
    const out = (await callRoute("GET /artifacts", { clientId: "u_sam" }, ctx)) as {
      artifacts: Row[];
    };
    expect(out.artifacts.map((a) => a.slug)).toEqual(["trip-planner"]);
    expect(out.artifacts[0]).not.toHaveProperty("content");
  });

  test("DELETE /artifacts/:slug deletes theirs, and says when there was none", async () => {
    const db = installFakeSupabase({ artifacts: [row(), row({ client_id: "u_kim" })] });
    const del = (slug: string) =>
      callRoute("DELETE /artifacts/:slug", { clientId: "u_sam", params: { slug } }, ctx);
    expect(await del("trip-planner")).toEqual({ deleted: true });
    expect(await del("trip-planner")).toEqual({ deleted: false });
    expect(rowsOf(db, "u_kim")).toHaveLength(1);
    expect(await callRoute("DELETE /artifacts/:slug", { clientId: "u_sam" }, ctx)).toEqual({
      deleted: false,
    });
  });
});
