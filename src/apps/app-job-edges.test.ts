import { tool } from "@alexkroman1/aai";
import { stubStepMcp } from "@alexkroman1/aai/experimental";
import {
  createToolContext,
  createWorkflowContext,
  runTool,
  stubGatewayRoute,
  toolOf,
} from "@alexkroman1/aai/testing";
import {
  installStubClientInbox,
  installStubFetchRoutes,
  installStubReporter,
  installStubSpeech,
  installStubStepDelegate,
} from "@alexkroman1/aai/testing/vitest";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { noticesOf } from "../../test/helpers/notices.ts";
import {
  installFakeSupabase,
  profileRows,
  SUPABASE_ENV,
  stubSupabaseEnv,
} from "../../test/helpers/supabase.ts";
import {
  appJobFlow,
  checkDone,
  NO_ANSWER_COMPLAINT,
  PROVEN_DONE,
  recording,
  spokenAnswer,
  UNVERIFIED_CHANGE,
  whenAndWhere,
  withoutWorkbench,
  worker,
} from "../../workflows/app-job.ts";

// The appJob run end to end with its own steps (the spoken and texted write-ups, the text
// to their verified phone, the email to their saved address), the watch tools a worker is
// handed, and the edges of the DONE check. What is pinned: a watch touches only this
// speaker's rows, a watch the app refuses is explained rather than reported started, a
// change nobody can prove is never said to be done, and a run says what didn't go.

const env = { ...SUPABASE_ENV, COMPOSIO_API_KEY: "ak_test", ASSEMBLYAI_API_KEY: "test-key" };
beforeEach(() => stubSupabaseEnv(env));
afterEach(() => vi.unstubAllEnvs());

const watchRow = {
  trigger_id: "ti_1",
  client_id: "kitchen",
  app: "gmail",
  trigger_slug: "GMAIL_NEW_GMAIL_MESSAGE",
  instruction: "an email from Sam",
  created_at: "2026-09-29T00:00:00Z",
};

/** A worker's tools, as the SDK's toolOf looks them up. */
const workerTools = (...args: Parameters<typeof worker>) => ({
  tools: worker(...args).tools ?? {},
});

/** Supabase holding kitchen's `watches`, and Composio's trigger calls answered by `composio`. */
function backends(
  composio: { status?: number; body: unknown } = { body: { trigger_id: "ti_9" } },
  watches = [watchRow],
) {
  return installFakeSupabase({ app_watches: [...watches] }, [
    (req) => {
      if (req.host !== "backend.composio.dev") return;
      if (req.method === "POST") return composio;
      return req.method === "DELETE" ? { body: {} } : { body: { items: [] } };
    },
  ]).net;
}

const ctx = () => createToolContext({ clientId: "kitchen", env });

describe("the worker's watch tools", () => {
  test("stop_watching with no id lists only this speaker's watches", async () => {
    const net = backends();
    const w = workerTools("kitchen", {}, { confirmed: true });
    expect(await runTool(toolOf(w, "stop_watching"), {}, ctx())).toEqual({
      watching: [{ watch_id: "ti_1", app: "gmail", for: "an email from Sam" }],
    });
    expect(net.to("GET supabase.test")[0]?.searchParams.get("client_id")).toBe("eq.kitchen");
    // Read-only: the list-only form of a job that wasn't confirmed lists the same.
    const ro = workerTools("kitchen", {}, { confirmed: false });
    expect(await runTool(toolOf(ro, "stop_watching"), {}, ctx())).toMatchObject({
      watching: [{ watch_id: "ti_1" }],
    });
  });

  test("stop_watching stops this speaker's watch, and not another's", async () => {
    const net = backends();
    const mine = workerTools("kitchen", {}, { confirmed: true });
    expect(await runTool(toolOf(mine, "stop_watching"), { watch_id: "ti_1" }, ctx())).toEqual({
      stopped: true,
    });
    const theirs = workerTools("bedroom", {}, { confirmed: true });
    expect(await runTool(toolOf(theirs, "stop_watching"), { watch_id: "ti_1" }, ctx())).toEqual({
      error: "Nothing is watched with that id.",
    });
    // Only kitchen's one stop reached Composio.
    expect(net.to("DELETE backend.composio.dev")).toHaveLength(1);
  });

  test("find_app_trigger says plainly when an app reports nothing", async () => {
    backends();
    const w = workerTools("kitchen", {}, { canWatch: true });
    expect(await runTool(toolOf(w, "find_app_trigger"), { app: "notion" }, ctx())).toEqual({
      error: "notion has no events it reports.",
    });
  });

  test("find_app_trigger hands over what an app can report, by the name watch_app takes", async () => {
    installStubFetchRoutes({
      "GET backend.composio.dev": {
        body: {
          items: [
            {
              slug: "GMAIL_NEW_GMAIL_MESSAGE",
              name: "New email",
              description: "New",
              type: "poll",
              config: {},
            },
          ],
        },
      },
    });
    const w = workerTools("kitchen", {}, { canWatch: true });
    expect(await runTool(toolOf(w, "find_app_trigger"), { app: "gmail" }, ctx())).toEqual({
      triggers: [
        {
          trigger: "GMAIL_NEW_GMAIL_MESSAGE",
          name: "New email",
          description: "New",
          polled: true,
          config: [],
        },
      ],
    });
  });

  test("watch_app starts a watch for this speaker with their words", async () => {
    const net = backends();
    const w = workerTools("kitchen", {}, { canWatch: true });
    const args = {
      app: "gmail",
      trigger: "GMAIL_NEW_GMAIL_MESSAGE",
      listen_for: "an email from Ana",
    };
    expect(await runTool(toolOf(w, "watch_app"), args, ctx())).toEqual({
      watching: "an email from Ana",
    });
    expect(net.to("POST supabase.test")[0]?.json).toMatchObject({
      trigger_id: "ti_9",
      client_id: "kitchen",
      instruction: "an email from Ana",
    });
  });

  test("watch_app at the limit, or refused by the app, says why; a server error fails the step", async () => {
    const args = { app: "gmail", trigger: "GMAIL_NEW_GMAIL_MESSAGE", listen_for: "Sam's email" };
    const w = workerTools("kitchen", {}, { canWatch: true });

    backends(
      undefined,
      Array.from({ length: 10 }, (_, i) => ({ ...watchRow, trigger_id: `ti_${i}` })),
    );
    expect(await runTool(toolOf(w, "watch_app"), args, ctx())).toEqual({
      error: expect.stringMatching(/Stop one first\.$/),
    });

    backends({ status: 400, body: { error: { message: "No connected account for gmail" } } });
    expect(await runTool(toolOf(w, "watch_app"), args, ctx())).toEqual({
      error: expect.stringContaining("connect"),
    });

    const down = backends({ status: 503, body: { error: { message: "unavailable" } } });
    await expect(runTool(toolOf(w, "watch_app"), args, ctx())).rejects.toThrow();
    expect(down.to("POST supabase.test")).toEqual([]);
  });
});

describe("a worker that ends without an answer", () => {
  test("is sent back, twice at most, told not to redo a change", async () => {
    const w = worker("kitchen", {}, { confirmed: true });
    const answer = (text: string) => ({ text, steps: 17, toolCalls: [] });
    expect(await w.guardrail?.(answer(""))).toBe(NO_ANSWER_COMPLAINT);
    expect(await w.guardrail?.(answer("DONE: msg_123"))).toBe(true);
    expect(w.maxRevisions).toBe(2);
    expect(NO_ANSWER_COMPLAINT).toContain("don't repeat any change");
  });
});

describe("whenAndWhere", () => {
  test("names their zone and the local time when one is saved", async () => {
    installFakeSupabase({
      profile: [
        ...profileRows("kitchen", { timezone: "America/Los_Angeles" }),
        ...profileRows("bedroom", { timezone: "Europe/Paris" }),
      ],
    });
    const now = new Date("2026-09-28T21:00:00Z");
    expect(await whenAndWhere("kitchen", now)).toBe(
      "It is now Monday, September 28, 2026 at 2:00 PM (America/Los_Angeles); " +
        "as an instant, 2026-09-28T21:00:00.000Z.",
    );
  });
});

describe("the whole run, with its own steps", () => {
  test("queues the answer, texts it to their phone, and tells them the email couldn't go", async () => {
    const speech = installStubSpeech();
    installStubClientInbox();
    vi.stubEnv("TEXTBELT_KEY", "tb-test");
    const model = stubGatewayRoute([
      "You have three new emails, one from Sam.",
      `  Your inbox: 3 new, 1 from Sam. ${"x".repeat(400)}`,
    ]);
    const db = installFakeSupabase({ profile: profileRows("kitchen", { phone: "+15035550100" }) }, [
      (req) => model.route(req),
      (req) =>
        req.host === "textbelt.com" ? { body: { success: true, textId: "t1" } } : undefined,
    ]);
    // The worker itself is the SDK's delegate, stubbed: Composio is connected for kitchen.
    const mcp = stubStepMcp({});
    installStubReporter();
    const delegate = installStubStepDelegate({ reply: "Three new emails." });
    const wctx = createWorkflowContext({ runId: "wrun_5" });
    const out = await appJobFlow(
      { task: "check my email", clientId: "kitchen", text: true, emailMe: true },
      wctx,
    ).finally(() => mcp.restore());
    expect(mcp.calls).toEqual([{ keys: ["composio"], options: { clientId: "kitchen" } }]);
    expect(delegate.calls[0]?.task).toBe("check my email");
    expect(out).toEqual({
      task: "check my email",
      said: "You have three new emails, one from Sam.",
      texted: { sent: true },
      emailed: { sent: false, why: "No email address is saved for you yet." },
    });
    expect(model.calls[0]?.prompt).toContain("Task: check my email\n\nAnswer:\nThree new emails.");
    // The text is trimmed and capped to one message, sent to the verified number only.
    const [sent] = db.net.to("POST textbelt.com");
    const body = JSON.stringify(sent?.body);
    expect(body).toContain("+15035550100");
    expect(body).toContain("Your inbox: 3 new");
    expect(noticesOf(db)).toEqual([
      expect.objectContaining({
        client_id: "kitchen",
        id: "wrun_5:announce#0",
        event: "app",
        text:
          "You have three new emails, one from Sam. I've texted it to you too. " +
          "I couldn't email it to you: No email address is saved for you yet.",
      }),
    ]);
    expect(speech.calls).toEqual([]);
  });
});

describe("the DONE check and the tool wrappers, at their edges", () => {
  test("a DONE line alone, proven, is said as done, never as its id; NOT DONE with no reason says so", () => {
    expect(checkDone("DONE: msg_12345", ['{"id":"msg_12345"}'])).toBe(PROVEN_DONE);
    // Only the closing line: nothing before what's said, not a blank line.
    expect(checkDone("NOT DONE: app refused", [])).toBe("It wasn't done: app refused.");
    expect(checkDone("DONE: abcd", [])).toBe(UNVERIFIED_CHANGE);
    expect(checkDone("Tried.\nNOT DONE:", [])).toBe("Tried.\nIt wasn't done: no reason given.");
    // Too short an id proves nothing, even when it is in what the app said.
    expect(checkDone("Posted.\nDONE: ok", ['{"ok":true}'])).toBe(`Posted.\n${UNVERIFIED_CHANGE}`);
  });

  test("a tool that answers nothing, or answers text, passes through unchanged and is recorded", async () => {
    const quiet = tool({ description: "q", inputSchema: z.object({}), execute: () => undefined });
    const wordy = tool({
      description: "w",
      inputSchema: z.object({}),
      execute: () => "plain text",
    });
    const seen: string[] = [];
    const rec = recording({ quiet, wordy }, seen);
    expect(await runTool(toolOf({ tools: rec }, "quiet"), {}, ctx())).toBeUndefined();
    expect(await runTool(toolOf({ tools: rec }, "wordy"), {}, ctx())).toBe("plain text");
    expect(seen).toEqual(["null", "plain text"]);

    const execute = "mcp_composio_composio_multi_execute_tool";
    const ro = withoutWorkbench({ [execute]: quiet });
    expect(await runTool(toolOf({ tools: ro }, execute), {}, ctx())).toBeUndefined();
  });

  test("a text that didn't go is said with its reason", () => {
    expect(
      spokenAnswer({ task: "t", clientId: "kitchen", text: true }, "Done.", {
        sent: false,
        why: "Out of quota",
      }),
    ).toBe("Done. I couldn't text it to you: Out of quota");
  });
});
