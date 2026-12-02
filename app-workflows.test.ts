import { mcpToolName, type ToolDef, tool } from "@alexkroman1/aai";
import { COMPOSIO_MCP_TOOLS, stubStepMcp } from "@alexkroman1/aai/experimental";
import { DEFAULT_CLIENT_DELIVERY_ATTEMPTS } from "@alexkroman1/aai/step";
import {
  createToolContext,
  createWorkflowContext,
  parseToolInput,
  runTool,
} from "@alexkroman1/aai/testing";
import {
  installStubClientInbox,
  installStubReporter,
  installStubSpeech,
  installStubStepDelegate,
  installStubWorkflows,
} from "@alexkroman1/aai/testing/vitest";
import { afterEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { appJob } from "./shared.ts";
import appTask from "./tools/app_task.ts";
import { appEventFlow } from "./workflows/app-event.ts";
import {
  appJobFailure,
  appJobFlow,
  checkDone,
  emailedLine,
  recording,
  spokenAnswer,
  UNVERIFIED_CHANGE,
  work,
  worker,
} from "./workflows/app-job.ts";

// The background halves of the household's apps: app_task's run and the watch events the
// webhook starts. Composio and the model are not reached here (apps.test.ts and
// watches.test.ts cover the calls); these pin who a run is for and what reaches the speaker.

describe("app_task", () => {
  test("starts a job for this speaker, keyed by its client id for the Running panel", async () => {
    const workflows = installStubWorkflows({ runId: "wrun_1" });
    const ctx = createToolContext({ clientId: "kitchen", workflows });
    const result = await runTool(appTask, { task: "summarize my last 50 emails" }, ctx);
    // No scripted handoff line: the SDK's TOOLS rule has the agent word it for the task.
    expect(result).toMatchObject({ started: true });
    expect(result).not.toHaveProperty("say_if_not_said");
    expect(JSON.stringify(result)).toContain("nothing is texted");
    expect(workflows.start).toHaveBeenCalledWith(
      appJob,
      {
        task: "summarize my last 50 emails",
        clientId: "kitchen",
        text: false,
        confirmed: false,
        watch: false,
        emailMe: false,
      },
      { key: "kitchen", label: "summarize my last 50 emails" },
    );
  });

  test("texts the answer only when they asked, and tells the agent so", async () => {
    const workflows = installStubWorkflows({ runId: "wrun_1" });
    const ctx = createToolContext({ clientId: "kitchen", workflows });
    const result = await runTool(appTask, { task: "summarize #general", text: true }, ctx);
    expect(result).toMatchObject({ started: true });
    expect(JSON.stringify(result)).toContain("and texts it");
    expect(workflows.start).toHaveBeenCalledWith(
      appJob,
      expect.objectContaining({ task: "summarize #general", text: true }),
      expect.anything(),
    );
  });

  test("a session with no speaker has no apps to work on", async () => {
    const workflows = installStubWorkflows();
    const ctx = createToolContext({ workflows });
    expect(await runTool(appTask, { task: "summarize my email" }, ctx)).toHaveProperty("error");
    expect(workflows.start).not.toHaveBeenCalled();
  });
});

/** Composio's meta tools as stepMcp would hand them over, by the names the worker calls. */
const mcpTools = Object.fromEntries(
  COMPOSIO_MCP_TOOLS.map((name) => [
    mcpToolName("composio", name),
    tool({ description: name, inputSchema: z.object({}), execute: () => ({}) }),
  ]),
);

describe("the appJob worker", () => {
  afterEach(() => vi.unstubAllEnvs());

  test("has Composio's MCP tools and the watch tools, and no run_code", () => {
    const w = worker("kitchen", mcpTools, { confirmed: true });
    expect(Object.keys(w.tools ?? {}).sort()).toEqual(
      [...Object.keys(mcpTools), "find_app_trigger", "stop_watching", "watch_app"].sort(),
    );
    expect(Object.keys(mcpTools)).toContain("mcp_composio_composio_search_tools");
    // run_code needs a Deno sandbox a plain deploy lacks: never offered.
    expect(w.builtinTools ?? []).toEqual([]);
  });

  test("work connects Composio for this speaker and hands its tools to the worker", async () => {
    vi.stubEnv("COMPOSIO_API_KEY", "ak_test");
    const mcp = stubStepMcp(mcpTools);
    try {
      installStubReporter();
      const delegate = installStubStepDelegate({ reply: "You have three new emails." });
      const answer = await work({ task: "check my email", clientId: "kitchen" });
      expect(answer).toBe("You have three new emails.");
      expect(mcp.calls).toEqual([{ keys: ["composio"], options: { clientId: "kitchen" } }]);
      const [call] = delegate.calls;
      expect(call?.task).toBe("check my email");
      // Unconfirmed: reads only, so no workbench (workflows/app-job.ts readOnly).
      const tools = Object.keys(call?.subagent.tools ?? {});
      expect(tools).toContain("mcp_composio_composio_multi_execute_tool");
      expect(tools).not.toContain("mcp_composio_composio_remote_workbench");
    } finally {
      mcp.restore();
    }
  });

  test("an unconfirmed worker can list watches but not start or stop one", async () => {
    const w = worker("kitchen", {}, { confirmed: false });
    const tools = Object.keys(w.tools ?? {});
    expect(tools).toContain("stop_watching");
    expect(tools).not.toContain("watch_app");
    expect(tools).not.toContain("find_app_trigger");
    // The list-only form takes no watch_id at all.
    expect(await parseToolInput(w.tools?.stop_watching as ToolDef, { watch_id: "t1" })).toEqual({});
    expect(w.systemPrompt).toMatch(/can only READ/);
    // Never pointed at the workbench tool; told it has none, so a parked result is narrowed.
    expect(w.systemPrompt).not.toMatch(/remote_workbench|REMOTE_WORKBENCH/i);
    expect(w.systemPrompt).toMatch(/no workbench/);
  });

  test("a confirmed job gets every Composio tool, the workbench included", async () => {
    vi.stubEnv("COMPOSIO_API_KEY", "ak_test");
    const mcp = stubStepMcp(mcpTools);
    try {
      installStubReporter();
      const delegate = installStubStepDelegate({ reply: "Sent." });
      await work({ task: "email sam I'm late", clientId: "kitchen", confirmed: true });
      expect(Object.keys(delegate.calls[0]?.subagent.tools ?? {})).toEqual(
        expect.arrayContaining(Object.keys(mcpTools)),
      );
    } finally {
      mcp.restore();
    }
  });
});

describe("a confirmed change is checked, not taken on the worker's word", () => {
  test("DONE with an id the app really returned: the answer, without the bookkeeping line", () => {
    const seen = ['{"successful":true,"data":{"id":"18c2f9a0b1"}}'];
    expect(checkDone("Emailed Sam that you're late.\nDONE: 18c2f9a0b1", seen)).toBe(
      "Emailed Sam that you're late.",
    );
  });

  test("an id the apps never returned, or none at all: said to be unconfirmed", () => {
    const seen = ['{"successful":false,"error":"rate limited"}'];
    expect(checkDone("Emailed Sam.\nDONE: 18c2f9a0b1", seen)).toBe(
      `Emailed Sam.\n${UNVERIFIED_CHANGE}`,
    );
    expect(checkDone("Emailed Sam.", seen)).toBe(`Emailed Sam.\n${UNVERIFIED_CHANGE}`);
  });

  test("NOT DONE keeps its reason", () => {
    expect(checkDone("Tried to post.\nNOT DONE: Slack isn't connected", [])).toBe(
      "Tried to post.\nIt wasn't done: Slack isn't connected.",
    );
  });

  test("recording passes results through and keeps them as text", async () => {
    const seen: string[] = [];
    const tools = recording(
      {
        t: tool({ description: "t", inputSchema: z.object({}), execute: () => ({ id: "abc123" }) }),
      },
      seen,
    );
    const run = tools.t?.execute as (a: unknown, c: unknown) => Promise<unknown>;
    expect(await run({}, {})).toEqual({ id: "abc123" });
    expect(seen).toEqual(['{"id":"abc123"}']);
  });

  test("work: a confirmed job whose worker only claims success is said to be unconfirmed", async () => {
    vi.stubEnv("COMPOSIO_API_KEY", "ak_test");
    const mcp = stubStepMcp(mcpTools);
    try {
      installStubReporter();
      installStubStepDelegate({ reply: "Sent Sam the email.\nDONE: msg_made_up" });
      const answer = await work({
        task: "email sam I'm late",
        clientId: "kitchen",
        confirmed: true,
      });
      expect(answer).toBe(`Sent Sam the email.\n${UNVERIFIED_CHANGE}`);
      // A read-only job is not checked: there is no change to prove.
      installStubStepDelegate({ reply: "You have 3 unread emails." });
      expect(await work({ task: "unread count", clientId: "kitchen" })).toBe(
        "You have 3 unread emails.",
      );
    } finally {
      mcp.restore();
    }
  });
});

describe("the appEvent workflow", () => {
  const input = {
    clientId: "kitchen",
    instruction: "an email from Sam",
    app: "gmail",
    trigger: "GMAIL_NEW_GMAIL_MESSAGE",
    event: '{"from":"Sam"}',
  };

  test("an event judged unwanted says nothing", async () => {
    const ctx = createWorkflowContext({
      runSteps: false,
      results: { judge: { tell: false, say: "" } },
    });
    expect(await appEventFlow(input, ctx)).toEqual({ told: false });
    expect(ctx.steps.map((s) => s.name)).toEqual(["judge"]);
  });

  test("a wanted event is told on the speaker under the run id", async () => {
    installStubSpeech({ pcmBytes: 3200 });
    const inbox = installStubClientInbox();
    const ctx = createWorkflowContext({
      runId: "wrun_9",
      results: { judge: { tell: true, say: "Sam just emailed about dinner." } },
    });
    expect(await appEventFlow(input, ctx)).toEqual({
      told: true,
      said: "Sam just emailed about dinner.",
    });
    expect(ctx.steps).toEqual([
      { name: "judge" },
      { name: "tell", maxAttempts: DEFAULT_CLIENT_DELIVERY_ATTEMPTS },
    ]);
    const [{ clientId, notice }] = inbox.calls as [(typeof inbox.calls)[number]];
    expect(clientId).toBe("kitchen");
    expect(notice).toMatchObject({
      id: "wrun_9",
      event: "app",
      data: { app: "gmail", said: "Sam just emailed about dinner." },
    });
  });
});

describe("the appJob announcement", () => {
  test("an unasked run is only said, with no word of a text", () => {
    expect(spokenAnswer({ task: "t", clientId: "kitchen" }, "Three new messages.")).toBe(
      "Three new messages.",
    );
  });

  test("an asked run says whether the text went", () => {
    const input = { task: "t", clientId: "kitchen", text: true };
    expect(spokenAnswer(input, "Three new messages.", { sent: true })).toBe(
      "Three new messages. I've texted it to you too.",
    );
    expect(spokenAnswer(input, "Three new messages.", { sent: false })).toMatch(
      /couldn't text it to you/,
    );
  });

  test("the run says the answer in one retried step under the run id", async () => {
    installStubSpeech();
    const inbox = installStubClientInbox();
    const ctx = createWorkflowContext({
      runId: "wrun_2",
      results: { work: "answer", writeSpoken: "Three new messages." },
    });
    await appJobFlow({ task: "t", clientId: "kitchen" }, ctx);
    expect(ctx.steps.at(-1)).toEqual({
      name: "announce",
      maxAttempts: DEFAULT_CLIENT_DELIVERY_ATTEMPTS,
    });
    expect(inbox.calls.at(-1)?.notice).toMatchObject({
      id: "wrun_2",
      event: "app",
      data: { said: "Three new messages." },
    });
  });

  test("a run that failed for good says why under its own id", async () => {
    installStubSpeech();
    const inbox = installStubClientInbox();
    expect(appJobFailure.maxAttempts).toBe(DEFAULT_CLIENT_DELIVERY_ATTEMPTS);
    await appJobFailure.run(new Error("Gmail is not connected."), {
      runId: "wrun_3",
      workflow: "appJob",
      input: { task: "t", clientId: "kitchen" },
    });
    expect(inbox.calls.at(-1)?.notice).toMatchObject({
      id: "wrun_3:failed",
      event: "app",
      data: { failed: true, said: "Sorry, I couldn't finish that: Gmail is not connected." },
    });
  });
});

describe("the appJob steps", () => {
  test("a read-only job retries, a confirmed one runs once", async () => {
    const run = async (confirmed: boolean) => {
      const ctx = createWorkflowContext({
        runSteps: false,
        results: { work: "Done.", writeSpoken: "Done." },
      });
      installStubSpeech({ pcmBytes: 3200 });
      installStubClientInbox();
      await appJobFlow({ task: "t", clientId: "kitchen", confirmed }, ctx);
      return ctx.steps.find((s) => s.name === "work");
    };
    expect(await run(false)).toEqual({ name: "work", maxAttempts: 3 });
    expect(await run(true)).toEqual({ name: "work", maxAttempts: 1 });
  });

  test("'email me' is sent by the job itself, once, and said", async () => {
    installStubSpeech({ pcmBytes: 3200 });
    installStubClientInbox();
    const ctx = createWorkflowContext({
      runSteps: false,
      results: {
        work: "Three new emails.",
        writeSpoken: "You have three new emails.",
        emailMe: { sent: true, to: "me@example.com" },
      },
    });
    const out = await appJobFlow(
      { task: "summarize my inbox", clientId: "kitchen", emailMe: true },
      ctx,
    );
    expect(ctx.steps.find((s) => s.name === "emailMe")).toEqual({
      name: "emailMe",
      maxAttempts: 1,
    });
    expect(out).toMatchObject({ emailed: { sent: true } });
    expect(emailedLine({ sent: true, to: "me@example.com" })).toBe(" I've emailed it to you too.");
    expect(emailedLine({ sent: false, why: "Gmail isn't connected." })).toMatch(/couldn't email/);
    expect(emailedLine(undefined)).toBe("");
  });
});
