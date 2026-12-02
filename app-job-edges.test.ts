import { type ToolDef, tool } from "@alexkroman1/aai";
import { stubStepMcp } from "@alexkroman1/aai/experimental";
import {
  createToolContext,
  createWorkflowContext,
  runTool,
  stubGatewayRoute,
} from "@alexkroman1/aai/testing";
import {
  installStubClientInbox,
  installStubReporter,
  installStubSpeech,
  installStubStepDelegate,
} from "@alexkroman1/aai/testing/vitest";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { installFetchRoutes } from "./test-fetch.ts";
import {
  appJobFlow,
  checkDone,
  PROVEN_DONE,
  recording,
  spokenAnswer,
  UNVERIFIED_CHANGE,
  whenAndWhere,
  withoutWorkbench,
  worker,
} from "./workflows/app-job.ts";

// The appJob run end to end with its own steps (the spoken and texted write-ups, the text
// to their verified phone, the email to their saved address), the watch tools a worker is
// handed, and the edges of the DONE check. What is pinned: a watch touches only this
// speaker's rows, a watch the app refuses is explained rather than reported started, a
// change nobody can prove is never said to be done, and a run says what didn't go.

const env = {
  SUPABASE_URL: "http://supabase.test",
  SUPABASE_SECRET_KEY: "sb-test",
  COMPOSIO_API_KEY: "ak_test",
  ASSEMBLYAI_API_KEY: "test-key",
};
beforeEach(() => {
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
});
afterEach(() => vi.unstubAllEnvs());

const watchRow = {
  trigger_id: "ti_1",
  client_id: "kitchen",
  app: "gmail",
  trigger_slug: "GMAIL_NEW_GMAIL_MESSAGE",
  instruction: "an email from Sam",
  created_at: "2026-09-29T00:00:00Z",
};

/** One of a worker's tools, by name. */
function toolOf(
  w: { tools?: Readonly<Record<string, ToolDef>> | undefined },
  name: string,
): ToolDef {
  const def = w.tools?.[name];
  if (!def) throw new Error(`the worker has no ${name}`);
  return def;
}

/** Supabase's app_watches for kitchen only, and Composio's trigger calls answered by `composio`. */
function backends(composio: { status?: number; body: unknown } = { body: { trigger_id: "ti_9" } }) {
  return installFetchRoutes({
    "GET supabase.test": (req) => ({
      body: req.searchParams.get("client_id") === "eq.kitchen" ? [watchRow] : [],
    }),
    "POST supabase.test": (req) => ({
      status: 201,
      body: [{ ...watchRow, ...(req.json as object) }],
    }),
    "DELETE supabase.test": { status: 204 },
    "POST backend.composio.dev": composio,
    "DELETE backend.composio.dev": { body: {} },
    "GET backend.composio.dev": { body: { items: [] } },
  });
}

const ctx = () => createToolContext({ clientId: "kitchen", env });

describe("the worker's watch tools", () => {
  test("stop_watching with no id lists only this speaker's watches", async () => {
    const net = backends();
    const w = worker("kitchen", {}, { confirmed: true });
    expect(await runTool(toolOf(w, "stop_watching"), {}, ctx())).toEqual({
      watching: [{ watch_id: "ti_1", app: "gmail", for: "an email from Sam" }],
    });
    expect(net.to("GET supabase.test")[0]?.searchParams.get("client_id")).toBe("eq.kitchen");
    // Read-only: the list-only form of a job that wasn't confirmed lists the same.
    const ro = worker("kitchen", {}, { confirmed: false });
    expect(await runTool(toolOf(ro, "stop_watching"), {}, ctx())).toMatchObject({
      watching: [{ watch_id: "ti_1" }],
    });
  });

  test("stop_watching stops this speaker's watch, and not another's", async () => {
    const net = backends();
    const mine = worker("kitchen", {}, { confirmed: true });
    expect(await runTool(toolOf(mine, "stop_watching"), { watch_id: "ti_1" }, ctx())).toEqual({
      stopped: true,
    });
    const theirs = worker("bedroom", {}, { confirmed: true });
    expect(await runTool(toolOf(theirs, "stop_watching"), { watch_id: "ti_1" }, ctx())).toEqual({
      error: "Nothing is watched with that id.",
    });
    // Only kitchen's one stop reached Composio.
    expect(net.to("DELETE backend.composio.dev")).toHaveLength(1);
  });

  test("find_app_trigger says plainly when an app reports nothing", async () => {
    backends();
    const w = worker("kitchen", {}, { canWatch: true });
    expect(await runTool(toolOf(w, "find_app_trigger"), { app: "notion" }, ctx())).toEqual({
      error: "notion has no events it reports.",
    });
  });

  test("find_app_trigger hands over what an app can report, by the name watch_app takes", async () => {
    installFetchRoutes({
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
    const w = worker("kitchen", {}, { canWatch: true });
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
    const w = worker("kitchen", {}, { canWatch: true });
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
    const w = worker("kitchen", {}, { canWatch: true });

    installFetchRoutes({
      "GET supabase.test": { body: Array.from({ length: 10 }, () => watchRow) },
    });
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

describe("whenAndWhere", () => {
  test("names their zone and the local time when one is saved", async () => {
    installFetchRoutes({
      "GET supabase.test": (req) => ({
        body:
          req.searchParams.get("client_id") === "eq.kitchen"
            ? [{ key: "timezone", value: "America/Los_Angeles" }]
            : [],
      }),
    });
    const now = new Date("2026-09-28T21:00:00Z");
    expect(await whenAndWhere("kitchen", now)).toBe(
      "It is now Monday, September 28, 2026 at 2:00 PM (America/Los_Angeles); " +
        "as an instant, 2026-09-28T21:00:00.000Z.",
    );
  });
});

describe("the whole run, with its own steps", () => {
  test("says the answer, texts it to their phone, and says the email couldn't go", async () => {
    installStubSpeech({ pcmBytes: 3200 });
    const inbox = installStubClientInbox();
    vi.stubEnv("TEXTBELT_KEY", "tb-test");
    const model = stubGatewayRoute([
      "You have three new emails, one from Sam.",
      `  Your inbox: 3 new, 1 from Sam. ${"x".repeat(400)}`,
    ]);
    const net = installFetchRoutes([
      (req) => model.route(req),
      (req) =>
        req.host === "supabase.test"
          ? {
              body:
                req.searchParams.get("client_id") === "eq.kitchen"
                  ? [{ key: "phone", value: "+15035550100" }]
                  : [],
            }
          : undefined,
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
    const [sent] = net.to("POST textbelt.com");
    const body = JSON.stringify(sent?.body);
    expect(body).toContain("+15035550100");
    expect(body).toContain("Your inbox: 3 new");
    expect(inbox.calls.at(-1)?.notice).toMatchObject({
      id: "wrun_5",
      data: {
        said:
          "You have three new emails, one from Sam. I've texted it to you too. " +
          "I couldn't email it to you: No email address is saved for you yet.",
      },
    });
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
