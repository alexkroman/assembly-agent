/** The def a DEPLOYED agent runs: authored, plus `tools/` and `system-prompt.md`. */
import deployedDef from "virtual:aai/agent";
import { assemblyAIPipeline, DEFAULT_SYSTEM_PROMPT } from "@alexkroman1/aai";
import {
  createToolContext,
  expectDeployable,
  expectPromptBuiltinsDeclared,
  runSessionContext,
  runSessionEnd,
} from "@alexkroman1/aai/testing";
import { installStubFetchRoutes, installStubWorkflows } from "@alexkroman1/aai/testing/vitest";
import { afterEach, describe, expect, test, vi } from "vitest";
import { VERBATIM_WINDOW_MS } from "#src/context.ts";
import {
  alert,
  appEvent,
  appJob,
  artifact,
  call,
  emailResult,
  memorize,
  remind,
  research,
} from "#src/shared.ts";
import agentDef from "./agent.ts";

// The agent's wiring: what it deploys with, what it may call, and what happens
// around a session. What each tool, workflow and route DOES is in its own spec.

const env = {
  SUPABASE_URL: "http://supabase.test",
  SUPABASE_SECRET_KEY: "sb-test",
};

/** Supabase answering by URL; anything unrouted is a 404. */
function backends(routes: { profile?: unknown; files?: unknown; down?: boolean }) {
  const down = { status: 503, body: "down" };
  return installStubFetchRoutes(
    {
      "http://supabase.test/rest/v1/profile": routes.down ? down : { body: routes.profile ?? [] },
      "http://supabase.test/rest/v1/memory_files": routes.down
        ? down
        : { body: routes.files ?? [] },
      "http://supabase.test/rest/v1/": routes.down ? down : { body: [] },
    },
    { unmatched: "notFound" },
  );
}
afterEach(() => vi.restoreAllMocks());

describe("the agent", () => {
  test("is deployable as a pipeline: the SDK's default stt and voice, on assemblyai-gemma-4-31b (east)", () => {
    const config = expectDeployable(deployedDef);
    expect(config.name).toBe("Home Speaker");
    expect(config.mode).toBe("pipeline");
    // A browser mic at the mouth: the SDK's default Voice Focus is the right one.
    expect(config.stt).toEqual(assemblyAIPipeline().stt);
    expect(config.llm).toEqual({
      kind: "assemblyai",
      options: {
        model: "assemblyai-gemma-4-31b",
        contextWindow: 256_000,
        baseUrl: "https://llmgw.use1.assemblyai.com/v1",
      },
    });
    expect(config.tts).toEqual(assemblyAIPipeline().tts);
    expect(config.s2s).toBeUndefined();
  });

  test("greets a new session, and is listed as the orb", () => {
    expect(agentDef.greeting).toBe("Hi, what can I do for you?");
    expect(agentDef.listing).toMatch(/orb/);
  });

  test("the builtins are pinned, with think kept and no text_me (it texts only the owner)", () => {
    // Order-sensitive on purpose: a builtin added or dropped should be a diff here.
    expect(deployedDef.builtinTools).toEqual([
      "think",
      "open_meteo",
      "google_places",
      "calculate",
      "visit_webpage",
    ]);
  });

  test("the custom tools are exactly tools/, and none shadows a declared builtin", () => {
    const tools = Object.keys(deployedDef.tools ?? {});
    expect(new Set(tools)).toEqual(
      new Set([
        "air_quality",
        "alert_me",
        "app_task",
        "call_status",
        "cancel_reminders",
        "confirm_phone",
        "create_artifact",
        "datetime",
        "deep_research",
        "delete_artifact",
        "edit_artifact",
        "email_me",
        "forget",
        "list_artifacts",
        "list_reminders",
        "place_call",
        "place_details",
        "pollen",
        "prepare_call",
        "read_memory_file",
        "remember",
        "remind_me",
        "search_memory",
        "search_news",
        "search_web",
        "stop",
        "text_me",
        "travel_time",
        "update_call",
        "update_memory_file",
        "update_profile",
      ]),
    );
    const builtins = new Set<string>(deployedDef.builtinTools ?? []);
    expect(tools.filter((t) => builtins.has(t))).toEqual([]);
  });

  test("the prompt is system-prompt.md, and every tool it names is one the model can call", () => {
    // deployedDef, not agentDef: the raw export carries the framework default, which
    // could not notice the file going missing.
    const prompt = String(deployedDef.systemPrompt);
    expect(prompt).not.toBe(DEFAULT_SYSTEM_PROMPT);
    const tools = Object.keys(deployedDef.tools ?? {});
    expect(expectPromptBuiltinsDeclared(deployedDef).sort()).toEqual([
      "calculate",
      "google_places",
      "open_meteo",
      "remember",
      "text_me",
      "visit_webpage",
    ]);
    const named = new Set(prompt.match(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g) ?? []);
    // Words the prompt quotes from tool inputs and results, not tool names.
    for (const word of [
      "about_them",
      "email_answer",
      "in_seconds",
      "offer_times",
      "open_now",
      "read_back",
    ])
      named.delete(word);
    // The scan above only sees snake_case; these are named by a single word.
    for (const word of ["pollen", "stop"]) {
      expect(prompt).toMatch(new RegExp(`\\b${word}\\b`));
      named.add(word);
    }
    const callable = new Set([...tools, ...(deployedDef.builtinTools ?? [])]);
    expect([...named].filter((n) => !callable.has(n))).toEqual([]);
  });

  test("the prompt keeps the spoken rules: short, no URLs, confirmed actions", () => {
    const prompt = String(deployedDef.systemPrompt);
    expect(prompt).toContain("never use lists, markdown, or URLs");
    expect(prompt).toContain("Never read a web address or link aloud");
    // No texting mid-conversation: there is no text_me.
    expect(prompt).toContain("call text_me right away");
    // Calls and app writes are the two things that act in the world: both wait for a yes.
    expect(prompt).toMatch(/call place_call only after\s+a clear yes/);
    expect(prompt).toMatch(/Never place a\s+call they did not just approve/);
    expect(prompt).toMatch(/a\s+post, a booking, a purchase, a deletion or a change/);
    expect(prompt).toMatch(/wait for a yes,\s+and do not call\s+app_task yet/);
    // …and a read never waits, texted or not: asking first made "text me what you find" stall.
    expect(prompt).toMatch(/Reading, searching or summarizing their accounts never needs a yes/);
    expect(prompt).toMatch(/call the stop\s+tool\s+and\s+say\s+nothing\s+at\s+all/);
  });

  test("its workflows are the shared.ts definitions the tools start", () => {
    // Identity, not shape: ctx.workflows.start(remind, …) in a tool is matched to the
    // registered run by this object.
    const shared = {
      remind,
      alert,
      research,
      memorize,
      call,
      appEvent,
      appJob,
      emailResult,
      artifact,
    };
    const workflows: Record<string, unknown> = agentDef.workflows ?? {};
    expect(new Set(Object.keys(workflows))).toEqual(new Set(Object.keys(shared)));
    for (const [name, wf] of Object.entries(shared)) expect(workflows[name], name).toBe(wf);
  });

  test("a session's runs are its signed-in user's, so the next visit finds them", () => {
    expect(agentDef.workflowKey?.(createToolContext({ clientId: "u_sam" }))).toBe("u_sam");
    // No user: the SDK falls back to the session id.
    expect(agentDef.workflowKey?.(createToolContext({}))).toBeUndefined();
  });

  test("the page's API is exactly these routes", () => {
    expect(new Set(Object.keys(agentDef.routes ?? {}))).toEqual(
      new Set([
        "DELETE /apps/:app",
        "DELETE /memory/file",
        "DELETE /tasks/:runId",
        "DELETE /watches/:id",
        "GET /apps",
        "GET /memory",
        "GET /memory/file",
        "GET /profile",
        "GET /sessions",
        "GET /tasks",
        "GET /watches",
        "POST /announce",
        "POST /apps/:app/connect",
        "POST /composio/webhook",
        "PUT /memory/file",
        "PUT /profile",
      ]),
    );
  });

  test("a deploy refuses to start without Supabase or the tools' keys", () => {
    expect(agentDef.requiredEnv).toEqual([
      "SUPABASE_URL",
      "SUPABASE_SECRET_KEY",
      "BRAVE_API_KEY",
      "GOOGLE_PLACES_API_KEY",
      "TEXTBELT_KEY",
      "COMPOSIO_API_KEY",
    ]);
    expect(expectDeployable(deployedDef).requiredEnv).toEqual(agentDef.requiredEnv);
  });
});

describe("a session's start", () => {
  test("the saved home address becomes the session's location, and history is windowed", async () => {
    const net = backends({
      profile: [{ key: "home_address", value: "742 Evergreen Terrace, Springfield" }],
      files: [
        { path: "MEMORY.md", content: "# Memory\n\n- Biscuit the dog is allergic to chicken\n" },
      ],
    });
    const before = Date.now();
    const ctx = await runSessionContext(agentDef, { sessionId: "s1", clientId: "spk-1", env });
    expect(ctx?.location).toBe("742 Evergreen Terrace, Springfield");
    expect(ctx?.instructions).toContain("Biscuit the dog is allergic to chicken");
    // The SDK replays the last VERBATIM_WINDOW_MS word for word; context.ts summarizes
    // only what is older, so the two must agree on the boundary.
    expect(ctx?.historySince).toBeGreaterThanOrEqual(before - VERBATIM_WINDOW_MS);
    expect(ctx?.historySince).toBeLessThanOrEqual(Date.now() - VERBATIM_WINDOW_MS);
    expect(ctx?.refuse).toBeUndefined();
    // Every read is this user's own: no request goes out without their client id.
    const reads = net.to(/supabase\.test/);
    expect(reads.length).toBeGreaterThan(0);
    for (const r of reads) expect(r.url).toContain("client_id=eq.spk-1");
  });

  test("no user id, nothing is read: no profile, no memory, no location", async () => {
    const net = backends({});
    const ctx = await runSessionContext(agentDef, { sessionId: "s1", env });
    expect(ctx?.location).toBeUndefined();
    expect(ctx?.instructions).toBeUndefined();
    expect(net.to(/supabase\.test/)).toEqual([]);
  });

  test("a backend outage never refuses the session: it starts, saying memory is unreachable", async () => {
    backends({ down: true });
    const ctx = await runSessionContext(agentDef, { sessionId: "s1", clientId: "spk-1", env });
    expect(ctx?.refuse).toBeUndefined();
    expect(ctx?.instructions).toContain("could not be read");
    expect(ctx?.location).toBeUndefined();
  });
});

describe("a session's end", () => {
  test("memorizes the conversation, keyed and deduped by session and watermark", async () => {
    const workflows = installStubWorkflows({ runId: "wrun_1" });
    await runSessionEnd(agentDef, {
      sessionId: "s1",
      clientId: "spk-1",
      env,
      workflows,
      lastEventIndex: 41,
    });
    expect(workflows.start).toHaveBeenCalledWith(
      memorize,
      { clientId: "spk-1", sessionId: "s1", throughEvent: 41 },
      { key: "s1:41", dedupeKey: "s1:41" },
    );
  });

  test("nothing to memorize without a user, or before the first event", async () => {
    const workflows = installStubWorkflows();
    await runSessionEnd(agentDef, { sessionId: "s1", env, workflows, lastEventIndex: 41 });
    await runSessionEnd(agentDef, {
      sessionId: "s1",
      clientId: "spk-1",
      env,
      workflows,
      lastEventIndex: -1,
    });
    expect(workflows.start).not.toHaveBeenCalled();
  });
});
