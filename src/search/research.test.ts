import { createToolContext, createWorkflowContext, runTool } from "@alexkroman1/aai/testing";
import {
  installStubFetchRoutes,
  installStubGateway,
  installStubWorkflows,
} from "@alexkroman1/aai/testing/vitest";
import { afterEach, describe, expect, test, vi } from "vitest";
import { research } from "#src/shared.ts";
import { installNoticeWorld } from "#test/helpers/notices.ts";
import deepResearch from "../../tools/deep_research.ts";
import { readyText, researchWorkflow, withSources } from "../../workflows/research.ts";
import { BRIEF_SYSTEM } from "../../workflows/research-prompts.ts";
import { TEXT_STEP, textOwner } from "../../workflows/text.ts";

// The research stages themselves (brief, angles, researchers, gaps, report) are the SDK's
// deepResearchWorkflow and tested there; this pins the speaker's side of it: its prompts,
// how it delivers, and what it says when it fails.

const a = { title: "Heat pumps, explained", url: "https://example.com/a" };
const b = { title: "Cold-climate models", url: "https://example.com/b" };

describe("withSources", () => {
  test("titles the text and appends the cited urls", () => {
    expect(withSources("heat pumps", " They work [2]. ", [a, b])).toBe(
      "Research: heat pumps\n\nThey work [2].\n\nSources:\n[2] https://example.com/b",
    );
  });

  test("sources that don't fit one text are dropped whole, last first", () => {
    const body = "They work [1][2].";
    const both = withSources("t", body, [a, b]);
    const oneLess = withSources("t", body, [a, b], both.length - 1);
    expect(oneLess).toBe(`Research: t\n\n${body}\n\nSources:\n[1] https://example.com/a`);
    expect(withSources("t", body, [a, b], 10)).toBe(`Research: t\n\n${body}`);
  });

  test("a report that cites nothing gets no sources list", () => {
    expect(withSources("x", "Inconclusive.", [a])).toBe("Research: x\n\nInconclusive.");
  });
});

describe("deep_research", () => {
  test("starts a run whose results only the agent tells them", async () => {
    const workflows = installStubWorkflows({ runId: "wrun_1" });
    const ctx = createToolContext({ clientId: "kitchen", workflows });
    const result = await runTool(deepResearch, { topic: "heat pumps for an old house" }, ctx);
    expect(result).toEqual({
      started: true,
      delivery:
        "you tell them when it's done (if their orb is off by then, the next time they turn it on)",
    });
    expect(workflows.start).toHaveBeenCalledWith(
      research,
      {
        topic: "heat pumps for an old house",
        clientId: "kitchen",
        text: false,
      },
      { key: "kitchen", label: "heat pumps for an old house" },
    );
  });

  test("texts the report too when they asked for a text", async () => {
    const workflows = installStubWorkflows({ runId: "wrun_1" });
    const ctx = createToolContext({ clientId: "kitchen", workflows });
    expect(await runTool(deepResearch, { topic: "heat pumps", text: true }, ctx)).toEqual({
      started: true,
      delivery:
        "you tell them when it's done (if their orb is off by then, the next time they turn it on), and it's texted",
    });
    expect(workflows.start).toHaveBeenCalledWith(
      research,
      expect.objectContaining({ text: true }),
      expect.anything(),
    );
  });

  test("from a browser tab it texts only when asked, and otherwise starts nothing", async () => {
    const workflows = installStubWorkflows();
    const ctx = createToolContext({ workflows });
    expect(await runTool(deepResearch, { topic: "heat pumps", text: true }, ctx)).toEqual({
      started: true,
      delivery: "texted",
    });
    vi.mocked(workflows.start).mockClear();
    const refused = await runTool(deepResearch, { topic: "heat pumps" }, ctx);
    expect(JSON.stringify(refused)).toContain("Ask whether to text them");
    expect(workflows.start).not.toHaveBeenCalled();
  });
});

const brief = { brief: "Heat pumps for an old house.", criteria: ["cost"] };
/** The SDK's stages, answered by name so the body reaches the speaker's own steps. */
const stages = {
  writeBrief: brief,
  planAngles: ["cost"],
  investigate: { angle: "cost", findings: "Rebates help [1].", sources: [a] },
  findGaps: [],
  writeReport: { report: "Rebates help [1].", summary: "Rebates make them affordable." },
};

describe("the research workflow", () => {
  afterEach(() => vi.unstubAllEnvs());
  const input = { topic: "heat pumps", clientId: "kitchen" };

  test("queues the summary for the agent, and texts only when asked", async () => {
    const ctx = createWorkflowContext({ runSteps: false, results: stages });
    expect(await researchWorkflow.run(input, ctx)).toEqual({
      topic: "heat pumps",
      summary: "Rebates make them affordable.",
      sources: 1,
      texted: { sent: false },
      announced: true,
    });
    expect(ctx.steps.slice(-1).map((s) => s.name)).toEqual(["announce"]);
    expect(ctx.steps.map((s) => s.name)).not.toContain("text");
  });

  test("a text they asked for is its own few-attempt step, before the announcement", async () => {
    const ctx = createWorkflowContext({
      runSteps: false,
      results: { ...stages, text: { sent: true } },
    });
    const out = await researchWorkflow.run({ ...input, text: true }, ctx);
    expect(out).toMatchObject({ texted: { sent: true } });
    expect(ctx.steps.slice(-2)).toMatchObject([
      { name: "text", maxAttempts: TEXT_STEP.maxAttempts },
      { name: "announce" },
    ]);
  });

  /** The engine's failure hook: tellFailure's `{ run, maxAttempts }`. */
  function failureHook() {
    const hook = researchWorkflow.onFailure;
    if (typeof hook !== "object") throw new Error("onFailure is not the engine's handler");
    return hook;
  }

  test("a failure fails the run, and the ENGINE's hook queues it for the agent", async () => {
    // No angles planned: the fan-out has nothing to map, and the pass throws.
    const ctx = createWorkflowContext({ runSteps: false, results: { writeBrief: brief } });
    await expect(researchWorkflow.run(input, ctx)).rejects.toThrow();
    expect(ctx.steps.map((s) => s.name)).not.toContain("announce");

    const { speech, notices } = installNoticeWorld();
    const hook = failureHook();
    // One write, retried a few times: never an hour of redelivery.
    expect(hook.maxAttempts).toBeLessThan(10);
    await hook.run(new Error("The search service is down."), {
      runId: "wrun_4",
      workflow: "research",
      input,
    });
    expect(notices()).toMatchObject([
      {
        client_id: "kitchen",
        id: "wrun_4:failed",
        event: "research",
        text: "Sorry, the research on heat pumps didn't finish. The search service is down.",
        data: { failed: true },
      },
    ]);
    expect(speech.calls).toEqual([]);
  });

  test("with nobody to tell, a failure queues nothing", async () => {
    const { inbox, notices } = installNoticeWorld();
    await failureHook().run(new Error("down"), {
      runId: "wrun_5",
      workflow: "research",
      input: { topic: "heat pumps" },
    });
    expect(inbox.calls).toEqual([]);
    expect(notices()).toEqual([]);
  });

  test("the brief is written with the speaker's prompt", async () => {
    vi.stubEnv("ASSEMBLYAI_API_KEY", "test-key");
    const gateway = installStubGateway(JSON.stringify(brief));
    const { writeBrief: _, ...rest } = stages;
    const ctx = createWorkflowContext({ results: { ...rest, announce: undefined } });
    await researchWorkflow.run(input, ctx);
    expect(gateway[0]?.system).toContain(BRIEF_SYSTEM);
  });

  test("the declared workflow is this one", () => {
    expect(research).toBe(researchWorkflow);
  });
});

describe("textOwner", () => {
  afterEach(() => vi.unstubAllEnvs());

  /** The user's profile phone (or none) and Textbelt; returns what Textbelt was sent. */
  function backends(opts: { phone?: string; textbelt?: unknown } = {}) {
    vi.stubEnv("SUPABASE_URL", "http://supabase.test");
    vi.stubEnv("SUPABASE_SECRET_KEY", "sb-test");
    const net = installStubFetchRoutes({
      "http://supabase.test/rest/v1/profile": {
        body: opts.phone ? [{ key: "phone", value: opts.phone }] : [],
      },
      "POST textbelt.com": { body: opts.textbelt ?? { success: true, textId: 1 } },
    });
    return {
      texts: () => net.to("POST textbelt.com").map((h) => h.json as Record<string, string>),
      profileReads: () => net.to(/supabase\.test\/rest\/v1\/profile/).map((h) => h.url),
    };
  }

  test("texts the user's own verified number, read by their id", async () => {
    vi.stubEnv("TEXTBELT_KEY", "test-key");
    const net = backends({ phone: "+15555550111" });
    expect(await textOwner("kitchen", "The report.")).toEqual({ sent: true });
    expect(net.texts()[0]).toMatchObject({ phone: "+15555550111", message: "The report." });
    expect(net.profileReads()).not.toEqual([]);
    for (const url of net.profileReads()) expect(url).toContain("client_id=eq.kitchen");
  });

  test("with no saved number it texts no one, and says why", async () => {
    vi.stubEnv("TEXTBELT_KEY", "test-key");
    const net = backends({});
    expect(await textOwner("kitchen", "r")).toEqual({
      sent: false,
      why: expect.stringContaining("phone number"),
    });
    expect(net.texts()).toEqual([]);
  });

  test("links are taken out before Textbelt sees the report", async () => {
    vi.stubEnv("TEXTBELT_KEY", "test-key");
    const net = backends({ phone: "+15555550111" });
    await textOwner("kitchen", "It works [1].\n\nSources:\n[1] https://example.com/heat-pumps");
    expect(String(net.texts()[0]?.message)).not.toContain("https://");
  });

  test("no TEXTBELT_KEY on the server: not sent, not a failed run", async () => {
    vi.stubEnv("TEXTBELT_KEY", "");
    const net = backends({ phone: "+15555550111" });
    expect(await textOwner("kitchen", "The report.")).toEqual({
      sent: false,
      why: expect.stringContaining("isn't set up"),
    });
    expect(net.texts()).toEqual([]);
  });

  test("a refusal is an answer, not a failed run", async () => {
    vi.stubEnv("TEXTBELT_KEY", "test-key-123456");
    backends({ phone: "+15555550111", textbelt: { success: false, error: "Out of quota" } });
    const texted = await textOwner("kitchen", "The report.");
    expect(texted).toMatchObject({ sent: false, why: expect.stringContaining("quota") });
    expect(JSON.stringify(texted)).not.toContain("test-key-123456");
  });
});

describe("the announcement", () => {
  test("queues the summary for the agent under the run's step id, speaking nothing", async () => {
    const { speech, notices } = installNoticeWorld();
    const ctx = createWorkflowContext({ runId: "wrun_9", results: stages });
    await researchWorkflow.run({ topic: "heat pumps", clientId: "kitchen" }, ctx);
    expect(notices()).toMatchObject([
      {
        client_id: "kitchen",
        id: "wrun_9:announce#0",
        event: "research",
        text: "Your research on heat pumps is ready. Rebates make them affordable.",
        data: { topic: "heat pumps" },
      },
    ]);
    expect(speech.calls).toEqual([]);
  });

  test("and whether the report was texted", () => {
    expect(readyText("heat pumps", "They work.", { sent: true })).toBe(
      "Your research on heat pumps is ready. They work. I've texted you the full report.",
    );
    expect(readyText("heat pumps", "They work.", { sent: false, why: "no credit" })).toBe(
      "Your research on heat pumps is ready. They work. I couldn't text you the full report: no credit",
    );
  });
});

describe("said cleanly, since the model reads it out as written", () => {
  test("a topic loses its command verb and end punctuation, and stays short", async () => {
    const { topicPhrase } = await import("../../workflows/research.ts");
    expect(
      topicPhrase(
        "Summarize the latest arXiv papers on speech AI, including links to the full papers.",
      ),
    ).toBe("the latest arXiv papers on speech AI");
    expect(topicPhrase("heat pumps for a 1920s house in Portland")).toBe(
      "heat pumps for a 1920s house in Portland",
    );
    expect(topicPhrase("Research e-bikes under $2000")).toBe("e-bikes under $2000");
    expect(topicPhrase("Lisbon neighborhoods for a week")).toBe("Lisbon neighborhoods for a week");
    // Long with no comma to cut at: cut at a word.
    expect(
      topicPhrase(
        "Compare every electric bike sold in Portland this year for hills and rain and price",
      ),
    ).toBe("every electric bike sold in Portland this year for hills and rain and");
    // Nothing left once the command goes: said as they asked it.
    expect(topicPhrase("Research .")).toBe("Research .");
  });

  test("a text failure is a reason to say: no links, no HTTP codes, no provider", async () => {
    const { plainWhy } = await import("../../workflows/text.ts");
    const why = plainWhy(
      "Textbelt refused the text: Invalid phone number or bad request. If your phone number " +
        "contains a +, please check. A text with a link needs the key allowed to send links: " +
        "https://textbelt.com/whitelist (HTTP 200)",
    );
    expect(why).toBe("Invalid phone number or bad request.");
    expect(plainWhy("Out of quota")).toBe("Out of quota.");
    expect(plainWhy("https://x.test (HTTP 500)")).toBe("the text didn't go through.");
  });
});
