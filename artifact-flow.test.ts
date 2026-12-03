import { createWorkflowContext } from "@alexkroman1/aai/testing";
import {
  installStubClientInbox,
  installStubSpeech,
  installStubStepDelegate,
} from "@alexkroman1/aai/testing/vitest";
import { afterEach, describe, expect, test, vi } from "vitest";
import { installFakeSupabase, stubSupabaseEnv } from "./test-supabase.ts";
import { artifactFailure, artifactFlow, BUILD_BUDGET, builder } from "./workflows/artifact.ts";
import { builderSystem, builderTask } from "./workflows/artifact-prompts.ts";

// The build run (workflows/artifact.ts) against fake Supabase and a stubbed builder: the
// file the builder writes is saved and the speaker says it's ready; an edit hands the
// builder the file as it is; one deleted before or while it's built ends quietly; and a
// failure marks the row with why and is said too.

afterEach(() => vi.unstubAllEnvs());

type Row = Record<string, unknown>;
const row = (over: Row = {}): Row => ({
  client_id: "u_sam",
  slug: "packing-list",
  kind: "document",
  extension: "html",
  name: "Packing List",
  request: "a printable packing list for a week in Lisbon",
  status: "building",
  content: "",
  error: null,
  updated_at: "2026-12-01T10:00:00Z",
  ...over,
});

function said(inbox: ReturnType<typeof installStubClientInbox>) {
  return inbox.calls.map((c) => ({
    clientId: c.clientId,
    event: c.notice.event,
    text: (c.notice as { data?: { said?: string } }).data?.said,
  }));
}

describe("the build run", () => {
  test("a new one: the builder's file is saved and announced as ready", async () => {
    stubSupabaseEnv();
    const db = installFakeSupabase({ artifacts: [row()] });
    installStubSpeech({ pcmBytes: 3200 });
    const inbox = installStubClientInbox();
    const desk = installStubStepDelegate({
      routes: { artifact_builder: "```html\n<h1>Packing</h1>\n```" },
    });
    const ctx = createWorkflowContext();
    const out = await artifactFlow({ clientId: "u_sam", slug: "packing-list" }, ctx);
    expect(out).toMatchObject({ slug: "packing-list", saved: true });
    expect(ctx.steps.map((s) => s.name)).toEqual(["build", "announce"]);
    const [call] = desk.calls;
    expect(call?.task).toBe(builderTask("Packing List", String(row().request)));
    expect(call?.task).not.toContain("Current file");
    const saved = db.tables.artifacts?.[0];
    expect(saved?.status).toBe("ready");
    expect(String(saved?.content)).toContain("<body><h1>Packing</h1></body>");
    expect(said(inbox)).toEqual([
      {
        clientId: "u_sam",
        event: "artifact",
        text: "Your Packing List is ready. It's under Artifacts on the page.",
      },
    ]);
  });

  test("an edit: the builder gets the file as it is, and it's announced as updated", async () => {
    stubSupabaseEnv();
    const before = "slug,price\na,1\n";
    installFakeSupabase({
      artifacts: [
        row({
          kind: "spreadsheet",
          extension: "csv",
          name: "Quotes",
          content: before,
          request: "a table\n\nThen: add a total",
        }),
      ],
    });
    installStubSpeech({ pcmBytes: 3200 });
    const inbox = installStubClientInbox();
    const desk = installStubStepDelegate({ reply: "slug,price\na,1\ntotal,1" });
    await artifactFlow(
      { clientId: "u_sam", slug: "packing-list", edit: true },
      createWorkflowContext(),
    );
    expect(desk.calls[0]?.task).toContain(`Current file:\n${before}`);
    expect(said(inbox)[0]?.text).toBe("Your Quotes is updated. It's under Artifacts on the page.");
  });

  test("deleted before it was built, or while: nothing saved, nothing said", async () => {
    stubSupabaseEnv();
    installStubSpeech();
    const inbox = installStubClientInbox();
    installFakeSupabase({ artifacts: [] });
    const desk = installStubStepDelegate({ reply: "<h1>x</h1>" });
    expect(
      await artifactFlow({ clientId: "u_sam", slug: "packing-list" }, createWorkflowContext()),
    ).toEqual({ slug: "packing-list", saved: false });
    expect(desk.calls).toEqual([]);
    // Deleted while the builder was writing: the save finds no row.
    installFakeSupabase({ artifacts: [row()] }, [
      (req) => (req.method === "PATCH" ? { status: 200, body: [] } : undefined),
    ]);
    expect(
      await artifactFlow({ clientId: "u_sam", slug: "packing-list" }, createWorkflowContext()),
    ).toEqual({ slug: "packing-list", saved: false });
    expect(inbox.calls).toEqual([]);
  });

  test("a builder that writes nothing fails the step, and the row keeps building", async () => {
    stubSupabaseEnv();
    const db = installFakeSupabase({ artifacts: [row()] });
    installStubStepDelegate({ reply: "   " });
    await expect(
      artifactFlow({ clientId: "u_sam", slug: "packing-list" }, createWorkflowContext()),
    ).rejects.toThrow("wrote nothing");
    expect(db.tables.artifacts?.[0]?.status).toBe("building");
  });

  test("a run that failed for good marks the row with why, and says it", async () => {
    stubSupabaseEnv();
    const db = installFakeSupabase({
      artifacts: [row(), row({ client_id: "u_kim" })],
    });
    installStubSpeech();
    const inbox = installStubClientInbox();
    await artifactFailure.run(new Error("The builder timed out."), {
      runId: "wrun_a",
      workflow: "artifact",
      input: { clientId: "u_sam", slug: "packing-list", edit: true },
    });
    expect(db.tables.artifacts?.[0]).toMatchObject({
      status: "failed",
      error: "The builder timed out.",
    });
    expect(db.tables.artifacts?.[1]?.status).toBe("building");
    expect(inbox.calls[0]?.notice).toMatchObject({
      id: "wrun_a:failed",
      event: "artifact",
      data: { failed: true, slug: "packing-list" },
    });
    expect(said(inbox)[0]?.text).toMatch(/^Sorry, I couldn't change that for you\./);
  });

  test("the failure is still said when the row can't be marked", async () => {
    stubSupabaseEnv();
    installFakeSupabase({}, [() => ({ status: 503, body: { message: "down" } })]);
    installStubSpeech();
    const inbox = installStubClientInbox();
    await artifactFailure.run(new Error("boom"), {
      runId: "wrun_b",
      workflow: "artifact",
      input: { clientId: "u_sam", slug: "packing-list" },
    });
    expect(said(inbox)[0]?.text).toMatch(/^Sorry, I couldn't build that for you\./);
  });
});

describe("the builder", () => {
  test("searches the web within its budget, and is told the file's kind", () => {
    const def = builder("page", "html");
    expect(def.name).toBe("artifact_builder");
    expect(def.builtinTools).toEqual(["brave_search", "visit_webpage"]);
    expect(def.maxSteps).toBe(BUILD_BUDGET);
    expect(def.systemPrompt).toBe(builderSystem("page", "html"));
    expect(builderSystem("page", "html")).toContain("self-contained HTML");
    expect(builderSystem("document", "html")).toContain("@media print");
    expect(builderSystem("markdown", "md")).toContain("Markdown");
    expect(builderSystem("spreadsheet", "csv")).toContain("RFC 4180");
    expect(builderSystem("other", "ics")).toContain("This file: .ics.");
  });
});
