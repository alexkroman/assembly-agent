import { createWorkflowContext } from "@alexkroman1/aai/testing";
import {
  installStubClientInbox,
  installStubSpeech,
  installStubStepDelegate,
} from "@alexkroman1/aai/testing/vitest";
import { afterEach, describe, expect, test, vi } from "vitest";
import { noticesOf } from "../../test/helpers/notices.ts";
import { installFakeSupabase, stubSupabaseEnv } from "../../test/helpers/supabase.ts";
import {
  artifactFailure,
  artifactFlow,
  NO_FILE_COMPLAINT,
  save,
  WRITE_BUDGET,
  writer,
} from "../../workflows/artifact.ts";
import { WRITER_SYSTEM, writerTask } from "../../workflows/artifact-prompts.ts";
import { MAX_ARTIFACTS } from "./artifacts.ts";

// The writing run (workflows/artifact.ts) against fake Supabase and a stubbed writer: a
// new file is saved under artifacts/ with a name of its own and announced; a change hands
// the writer the file as it is and saves over it; a file deleted before its change ends
// quietly; and a failure is queued too.

afterEach(() => vi.unstubAllEnvs());

const file = (path: string, content: string, client = "u_sam") => ({
  client_id: client,
  path,
  content,
  updated_at: "2026-12-01T10:00:00Z",
});
const contentOf = (db: ReturnType<typeof installFakeSupabase>, path: string) =>
  db.tables.memory_files?.find((r) => r.client_id === "u_sam" && r.path === path)?.content;

/** The notices the run queued for the agent to tell (notices.ts). */
function told(db: ReturnType<typeof installFakeSupabase>) {
  return noticesOf(db).map((n) => ({ clientId: n.client_id, event: n.event, text: n.text }));
}

describe("the writing run", () => {
  test("a new file is saved under a free name in artifacts/, and announced", async () => {
    stubSupabaseEnv();
    const db = installFakeSupabase({
      memory_files: [file("artifacts/packing-list.md", "# Packing List\n")],
    });
    const speech = installStubSpeech();
    installStubClientInbox();
    const desk = installStubStepDelegate({
      routes: { artifact_writer: "```md\n# Lisbon Packing\n\n- [ ] sunscreen\n```" },
    });
    const ctx = createWorkflowContext();
    const request = "a packing list for a week in Lisbon";
    const out = await artifactFlow({ clientId: "u_sam", name: "Packing List", request }, ctx);
    expect(out).toEqual({ saved: true, path: "artifacts/packing-list-2.md" });
    expect(ctx.steps.map((s) => s.name)).toEqual(["write", "save", "announce"]);
    expect(desk.calls[0]?.task).toBe(writerTask({ name: "Packing List", request }));
    expect(contentOf(db, "artifacts/packing-list-2.md")).toBe(
      "# Lisbon Packing\n\n- [ ] sunscreen\n",
    );
    expect(contentOf(db, "artifacts/packing-list.md")).toBe("# Packing List\n");
    expect(told(db)).toEqual([
      {
        clientId: "u_sam",
        event: "artifact",
        text: "Your Packing List is saved. It's in your memory files, under artifacts.",
      },
    ]);
    expect(noticesOf(db)[0]?.data).toEqual({ path: "artifacts/packing-list-2.md" });
    expect(speech.calls).toEqual([]);
  });

  test("a change: the writer gets the file as it is, and it's saved over, as updated", async () => {
    stubSupabaseEnv();
    const before = "# Trip Plan\n\n- Day 1: Tokyo\n";
    const db = installFakeSupabase({ memory_files: [file("artifacts/trip-plan.md", before)] });
    installStubClientInbox();
    const desk = installStubStepDelegate({
      reply: "# Japan Trip\n\n- Day 1: Tokyo\n- Day 2: Osaka",
    });
    const out = await artifactFlow(
      { clientId: "u_sam", path: "artifacts/trip-plan.md", request: "add Osaka" },
      createWorkflowContext(),
    );
    expect(out).toEqual({ saved: true, path: "artifacts/trip-plan.md" });
    expect(desk.calls[0]?.task).toContain("Change:\nadd Osaka");
    expect(desk.calls[0]?.task).toContain(`Current file:\n${before}`);
    expect(contentOf(db, "artifacts/trip-plan.md")).toBe(
      "# Japan Trip\n\n- Day 1: Tokyo\n- Day 2: Osaka\n",
    );
    expect(told(db)[0]?.text).toBe(
      "Your Japan Trip is updated. It's in your memory files, under artifacts.",
    );
  });

  test("a change whose reply drops the title keeps the file's own", async () => {
    stubSupabaseEnv();
    const db = installFakeSupabase({ memory_files: [file("artifacts/notes.md", "plain\n")] });
    installStubClientInbox();
    installStubStepDelegate({ reply: "plainer" });
    await artifactFlow(
      { clientId: "u_sam", path: "artifacts/notes.md", request: "shorter" },
      createWorkflowContext(),
    );
    expect(contentOf(db, "artifacts/notes.md")).toBe("# artifacts/notes.md\n\nplainer\n");
  });

  test("a file deleted before its change: nothing written, nothing told", async () => {
    stubSupabaseEnv();
    const db = installFakeSupabase({ memory_files: [] });
    const inbox = installStubClientInbox();
    const desk = installStubStepDelegate({ reply: "# x" });
    expect(
      await artifactFlow(
        { clientId: "u_sam", path: "artifacts/gone.md", request: "more" },
        createWorkflowContext(),
      ),
    ).toEqual({ saved: false });
    expect(desk.calls).toEqual([]);
    expect(inbox.calls).toEqual([]);
    expect(noticesOf(db)).toEqual([]);
  });

  test("a full shelf, a name with nothing usable, or an empty reply", async () => {
    stubSupabaseEnv();
    const full = Array.from({ length: MAX_ARTIFACTS }, (_, i) =>
      file(`artifacts/a-${i}.md`, "# A\n"),
    );
    installFakeSupabase({ memory_files: full });
    installStubStepDelegate({ reply: "# B" });
    await expect(
      artifactFlow({ clientId: "u_sam", name: "B", request: "b" }, createWorkflowContext()),
    ).rejects.toThrow("delete one first");
    // A name with no letters still gets a file, under "untitled", titled as asked.
    const db = installFakeSupabase({ memory_files: [] });
    installStubClientInbox();
    installStubStepDelegate({ reply: "- one" });
    await artifactFlow({ clientId: "u_sam", name: "!!", request: "x" }, createWorkflowContext());
    expect(contentOf(db, "artifacts/untitled.md")).toBe("# !!\n\n- one\n");
    await artifactFlow({ clientId: "u_sam", request: "x" }, createWorkflowContext());
    expect(contentOf(db, "artifacts/untitled-2.md")).toBe("# Untitled\n\n- one\n");
    installStubStepDelegate({ reply: "  " });
    await expect(
      artifactFlow({ clientId: "u_sam", name: "C", request: "c" }, createWorkflowContext()),
    ).rejects.toThrow("wrote nothing");
  });

  test("a save retried after it went through finds its file, not a second name", async () => {
    stubSupabaseEnv();
    const db = installFakeSupabase({
      memory_files: [file("artifacts/gift-ideas.md", "# Gift Ideas\n\n- older\n")],
    });
    const input = { clientId: "u_sam", name: "Gift Ideas", request: "gift ideas" };
    const draft = "# Gift Ideas\n\n- a scarf\n";
    expect(await save(input, draft)).toBe("artifacts/gift-ideas-2.md");
    expect(await save(input, draft)).toBe("artifacts/gift-ideas-2.md");
    // The same words under another name are a new file of their own.
    expect(await save({ ...input, name: "Scarves" }, draft)).toBe("artifacts/scarves.md");
    expect(db.tables.memory_files?.map((r) => r.path)).toEqual([
      "artifacts/gift-ideas.md",
      "artifacts/gift-ideas-2.md",
      "artifacts/scarves.md",
    ]);
  });

  test("a run that failed for good is queued, as a write or a change", async () => {
    stubSupabaseEnv();
    const db = installFakeSupabase();
    installStubClientInbox();
    await artifactFailure.run(new Error("The writer timed out."), {
      runId: "wrun_a",
      workflow: "artifact",
      input: { clientId: "u_sam", name: "P", request: "p" },
    });
    await artifactFailure.run(new Error("boom"), {
      runId: "wrun_b",
      workflow: "artifact",
      input: { clientId: "u_sam", path: "artifacts/p.md", request: "p" },
    });
    expect(noticesOf(db)[0]).toMatchObject({
      client_id: "u_sam",
      id: "wrun_a:failed",
      event: "artifact",
      data: { failed: true },
    });
    expect(told(db).map((s) => String(s.text).split(".")[0])).toEqual([
      "Sorry, I couldn't write that for you",
      "Sorry, I couldn't change that for you",
    ]);
  });
});

describe("the writer", () => {
  test("searches the web within its budget, and writes only Markdown", () => {
    expect(writer.name).toBe("artifact_writer");
    expect(writer.builtinTools).toEqual(["brave_search", "visit_webpage"]);
    expect(writer.maxSteps).toBe(WRITE_BUDGET);
    expect(writer.systemPrompt).toBe(WRITER_SYSTEM);
    expect(WRITER_SYSTEM).toContain("Markdown and only Markdown");
  });

  test("is sent back, twice at most, when it ends without the file", async () => {
    const answer = (text: string) => ({ text, steps: WRITE_BUDGET + 1, toolCalls: [] });
    expect(await writer.guardrail?.(answer(" \n"))).toBe(NO_FILE_COMPLAINT);
    expect(await writer.guardrail?.(answer("# Gift Ideas"))).toBe(true);
    expect(writer.maxRevisions).toBe(2);
  });
});
