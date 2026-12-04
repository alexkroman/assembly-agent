import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { COMPOSIO_BASE_URL } from "@alexkroman1/aai/experimental";
import { setSessionLocation, setSessionTimeZone } from "@alexkroman1/aai/host-internal";
import { llm } from "@alexkroman1/aai/llm";
import {
  type EvalSession,
  type EvalWorkflows,
  evalNetwork,
  type evalSimulation,
  installStubClientInbox,
} from "@alexkroman1/aai-runtime/testing/vitest";
import { beforeEach } from "vitest";
import { apps } from "#src/apps/apps.ts";
import PER_USER_TABLES from "../supabase/per-user-tables.json" with { type: "json" };

// Shared by agent.eval.test.ts: the eval tenant, the REAL hosted Supabase it is seeded
// and cleaned in, and the fake network every case runs behind.
//
// Only side effects are faked: Textbelt, Twilio and Composio's Gmail send. Everything a
// tool READS (Supabase, Brave, Google, Open-Meteo, Composio's catalogue) is real, so a
// green run says the tools work against the services they will use.

// Captured before describeEval swaps the global fetch for the suite's network: seeding
// and cleanup are the harness's, not the agent's, and must not appear in its log.
const realFetch = globalThis.fetch.bind(globalThis);

/** A dotenv file, parsed by Node (quotes, `export`, comments); {} when it's missing. */
function envFile(name: string): Record<string, string> {
  try {
    return parseEnv(readFileSync(new URL(name, import.meta.url), "utf8")) as Record<string, string>;
  } catch {
    return {};
  }
}
const env = { ...envFile("../.env"), ...process.env } as Record<string, string | undefined>;
/** What the SDK's Composio client needs to read the catalog (GETs below pass through). */
const catalogCtx = { env: { COMPOSIO_API_KEY: env.COMPOSIO_API_KEY ?? "" } };
/**
 * The catalog entry route, `GET <base>/tools/<SLUG>`, under the SDK's own base path (it is
 * versioned: `/api/v3.1` today), so the gate's lookups never loop back into the gate.
 */
const CATALOG_PATH = new RegExp(
  `^${new URL(COMPOSIO_BASE_URL).pathname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/tools/[A-Za-z0-9_]+$`,
);

/**
 * The agent's env, as `aai dev` would build it: every name `.env.example` declares, with
 * its value from `.env` (or the shell). `aai eval` hands the session only the provider
 * credentials, so a suite whose tools read Supabase passes the rest itself.
 */
export const AGENT_ENV: Record<string, string> = Object.fromEntries(
  Object.keys(envFile("../.env.example"))
    .filter((k) => env[k])
    .map((k) => [k, env[k] as string]),
);
export const SUPABASE_URL = (env.SUPABASE_URL ?? "").replace(/\/+$/, "");
const SECRET = env.SUPABASE_SECRET_KEY ?? "";
export const SUPABASE_HOST = SUPABASE_URL ? new URL(SUPABASE_URL).hostname : "supabase.invalid";

/**
 * The model that GRADES judged cases, the same whatever model the agent runs on. Unset,
 * `evalSimulation` judges on the agent's own model: each model then graded itself, and
 * gemma's truncated verdict JSON failed cases whose every criterion it had passed. A
 * fixed judge makes two models' runs comparable. Pass it to every `evalSimulation`.
 *
 * The AssemblyAI gateway, reached as a plain OpenAI-compatible endpoint (a provider name
 * the registry doesn't know, plus a `baseUrl`) for one reason: that client merges
 * `providerOptions` into the request body, and the judge needs `max_tokens`. The SDK's
 * judge sends none, so the gateway caps its answer at 1000 tokens, reasoning included:
 * measured, 444 of 973 were reasoning on an eight-criterion verdict, and wordier tries
 * were cut off mid-JSON (AI_NoObjectGeneratedError) on every judge model tried. Starved
 * to "low" reasoning instead, both Sonnet and Opus ruled criteria failed with reasons
 * that said they passed. Same key, same gateway; only the budget changes.
 */
export const JUDGE_LLM = llm({
  provider: "assemblyai-judge",
  baseUrl: "https://llm-gateway.assemblyai.com/v1",
  apiKeyEnv: "ASSEMBLYAI_API_KEY",
  model: "claude-opus-5-5",
  providerOptions: { max_tokens: 8000, reasoning_effort: "medium" },
});

/** The agent under test, as agent.eval.test.ts loads it (`virtual:aai/agent` resolves
 * only beside agent.ts, so the case modules here are handed it rather than importing it). */
type EvalAgent = Parameters<typeof evalSimulation>[0]["agent"];
let agentUnderTest: EvalAgent | undefined;

/** Hand the case modules the agent: once, at the top of agent.eval.test.ts. */
export function setEvalAgent(agent: EvalAgent): void {
  agentUnderTest = agent;
}

/** The agent under test, for a case module's evalSimulation. */
export function evalAgent(): EvalAgent {
  if (!agentUnderTest) throw new Error("setEvalAgent(agentDef) was not called");
  return agentUnderTest;
}

/**
 * The eval tenant, one per CASE: unique, so a run never reads another's rows, and fresh
 * for every case, so no case hears another. A session replays its user's last hours of
 * conversation word for word (context.ts, `historySince`) from the runtime's own event
 * store, which cleanup() doesn't reach: on one shared tenant the 40th case opened on the
 * 39 conversations before it, and a model that copies its context (gemma, which took up
 * echoing every earlier session's greeting) was measured on the pile-up rather than on
 * the case. Repeats of one case (AAI_EVAL_REPEAT) still share it.
 */
let current = mintClient();
const minted = [current];
function mintClient(): string {
  return `u_eval_${randomBytes(6).toString("hex")}`;
}

/** The tenant of the case that is running (or about to). */
export function evalClient(): string {
  return current;
}

/** Start the next case on a tenant of its own: first thing in the suite's beforeEach. */
export function nextEvalClient(): string {
  current = mintClient();
  minted.push(current);
  pendingClient = {};
  return current;
}

/**
 * Where the next session's browser says it is, and its zone, as the page reports them on
 * connect (?location=, ?tz=). An eval session has no socket to carry them, and the
 * context is built WHEN IT STARTS, before a case body runs: setSessionLocation from the
 * body comes too late for anything the opening says. So a case's seed sets this, and
 * atClient's sessionContext records it for the session as it starts. Reset per case.
 */
let pendingClient: { location?: string; timeZone?: string } = {};

/** The next session's browser location ("lat,lng") and IANA zone: from a case's seed. */
export function nextSessionAt(client: { location?: string; timeZone?: string }): void {
  pendingClient = client;
}

/** `agent`, recording nextSessionAt's location and zone for each session as it starts. */
export function atClient<A extends { sessionContext?: unknown }>(agent: A): A {
  const inner = agent.sessionContext as ((args: { sessionId: string }) => unknown) | undefined;
  if (!inner) return agent;
  return {
    ...agent,
    sessionContext: (args: { sessionId: string }) => {
      const { location, timeZone } = pendingClient;
      if (location) setSessionLocation(args.sessionId, location);
      if (timeZone) setSessionTimeZone(args.sessionId, timeZone);
      return inner(args);
    },
  };
}

/** PostgREST with the secret key, on the real network. */
export async function db<T = unknown>(
  path: string,
  init: { method?: string; body?: unknown; prefer?: string } = {},
): Promise<T> {
  const res = await realFetch(`${SUPABASE_URL}/rest/v1${path}`, {
    method: init.method ?? "GET",
    headers: {
      apikey: SECRET,
      authorization: `Bearer ${SECRET}`,
      "content-type": "application/json",
      ...(init.prefer ? { prefer: init.prefer } : {}),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  if (!res.ok) throw new Error(`Supabase ${res.status} ${path}: ${await res.text()}`);
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

/** The PostgREST filter for the running case's rows. */
const mine = () => `client_id=eq.${current}`;

/** Write a memory file for the eval tenant. */
export async function seedFile(path: string, content: string): Promise<void> {
  await db("/memory_files?on_conflict=client_id,path", {
    method: "POST",
    prefer: "resolution=merge-duplicates,return=minimal",
    body: { client_id: current, path, content },
  });
}

export async function readFile(path: string): Promise<string | undefined> {
  const rows = await db<{ content: string }[]>(
    `/memory_files?${mine()}&path=eq.${encodeURIComponent(path)}&select=content`,
  );
  return rows[0]?.content;
}

export async function seedProfile(fields: Record<string, string>): Promise<void> {
  await db("/profile?on_conflict=client_id,key", {
    method: "POST",
    prefer: "resolution=merge-duplicates,return=minimal",
    body: Object.entries(fields).map(([key, value]) => ({ client_id: current, key, value })),
  });
}

export async function readProfile(): Promise<Record<string, string>> {
  const rows = await db<{ key: string; value: string }[]>(`/profile?${mine()}&select=key,value`);
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

/** Every row in every per-user table for `filter`'s tenants. */
async function wipe(filter: string): Promise<void> {
  // A scripted run with no .env has no database to clean.
  if (!SUPABASE_URL) return;
  // The same list the tenancy guard checks (scripts/guards.mjs), so a new table is both.
  for (const table of PER_USER_TABLES) {
    await db(`/${table}?${filter}`, { method: "DELETE" }).catch((err: unknown) =>
      console.warn(`cleanup ${table}: ${String(err)}`),
    );
  }
}

/** Every row the running case's tenant wrote, everywhere. */
export async function cleanup(): Promise<void> {
  await wipe(mine());
}

/** Every row any of this run's tenants wrote: the suite's afterAll. */
export async function cleanupAll(): Promise<void> {
  await wipe(`client_id=in.(${minted.join(",")})`);
}

/** Delete this tenant's rows between cases that must start from nothing. */
export async function reset(...tables: string[]): Promise<void> {
  for (const t of tables) await db(`/${t}?${mine()}`, { method: "DELETE" });
}

/** A fictional number (555-01xx is reserved for fiction). */
export const EVAL_PHONE = "+15035550142";

type Texted = { number: string; message: string };
type Dialed = { to: string; url: string };
type Mailed = { body: unknown };

/** The fakes' record of what would have left the machine. */
export type FakeState = { texts: Texted[]; calls: Dialed[]; mails: Mailed[] };

/** A request body, form- or JSON-encoded, as fields. */
function fields(text: string): Record<string, string> {
  try {
    return JSON.parse(text) as Record<string, string>;
  } catch {
    return Object.fromEntries(new URLSearchParams(text));
  }
}

/**
 * The fake network. `openWeb` lets every other https request through to the real
 * network — for deep research, whose pages are on hosts nobody can list in advance. The
 * fakes are URL-prefix keys so they still win over that catch-all (the longest matching
 * prefix answers).
 */
export function network({
  openWeb = false,
  routes = {},
}: {
  openWeb?: boolean;
  /** A case's own fixtures (a stubbed service answer), over the shared ones. */
  routes?: NonNullable<Parameters<typeof evalNetwork<FakeState>>[0]>["routes"];
} = {}) {
  return evalNetwork<FakeState>({
    state: () => ({ texts: [], calls: [], mails: [] }),
    routes: {
      ...(openWeb ? { "https://": (request: Request) => realFetch(request) } : {}),
      // Every text (verification codes, texted reports): recorded, never sent.
      "https://textbelt.com": (_req, { text }, state) => {
        const f = fields(text);
        state.texts.push({ number: f.phone ?? "", message: f.message ?? "" });
        return { success: true, textId: `eval-${state.texts.length}`, quotaRemaining: 100 };
      },
      // Every call Twilio would place: recorded, never dialed.
      "https://api.twilio.com": (_req, { text, method }, state) => {
        if (method !== "POST") return { status: "completed" };
        const f = fields(text);
        state.calls.push({ to: f.To ?? "", url: f.Url ?? f.Twiml ?? "" });
        return { sid: `CA${"0".repeat(32)}`, status: "queued" };
      },
      // Composio: the catalogue, sessions and reads are real; EVERY write is faked. Any
      // action slug in the request that the SDK's read-only gate wouldn't pass (a send, reply,
      // create, delete…) and any trigger creation is answered here and recorded, so a
      // live eval never changes the real account.
      "https://backend.composio.dev": async (request, info, state) => {
        // A catalog read (the gate below asking what an action is) changes nothing.
        if (info.method === "GET" && CATALOG_PATH.test(info.url.pathname)) {
          return await realFetch(request);
        }
        const where = `${info.url.pathname} ${info.text}`;
        const slugs = [...new Set(where.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g) ?? [])];
        const reads = await Promise.all(
          slugs.map((s) => s.startsWith("COMPOSIO_") || apps.isReadAction(catalogCtx, s)),
        );
        const writes = slugs.filter((_, i) => !reads[i]);
        if (writes.length || (/trigger/i.test(info.url.pathname) && info.method !== "GET")) {
          state.mails.push({ body: info.body });
          return { successful: true, data: { id: "eval-write" }, error: null };
        }
        return await realFetch(request);
      },
      ...routes,
    },
    passthrough: [
      SUPABASE_HOST,
      "*.open-meteo.com",
      "api.search.brave.com",
      "*.googleapis.com",
      "*.composio.dev",
      "en.wikipedia.org",
      "example.com",
    ],
  });
}

/**
 * End a case cleanly: hang up (which runs onSessionEnd, starting the dream) and settle
 * every run, so no run outlives the case's fakes.
 */
export async function finish(session: EvalSession, workflows: EvalWorkflows | undefined) {
  await session.close();
  return (await workflows?.settleAll({ timeoutMs: 240_000 })) ?? [];
}

export type CaseContext = { readonly session: EvalSession; readonly workflows?: EvalWorkflows };
export type CaseFn<C, O = never> = (
  name: string,
  body: (ctx: C) => Promise<void>,
  options?: O,
) => void;

/**
 * describeEval's `test`, as every case here wants it:
 *
 * - LIVE by default. No case is written against a script, so without a key the suite
 *   skips rather than measuring a stub.
 * - Settled and wiped at the end, pass or fail. The runtime closes the session and the
 *   engine but does NOT settle runs (it drains only for `steps` suites), so a run still
 *   in flight — the memorize run remember starts — would keep writing this tenant's rows
 *   into the next case. Every case seeds its own rows, so all of them go.
 *
 * A case that reads its runs' output calls finish() itself; the second one here is a
 * no-op on a closed session and settled runs.
 */
export function evalCase<C extends CaseContext, O extends { live?: boolean }>(
  evalTest: CaseFn<C, O>,
): CaseFn<C, O> {
  return (name, body, options) =>
    evalTest(
      name,
      async (ctx) => {
        try {
          await body(ctx);
        } finally {
          await finish(ctx.session, ctx.workflows).catch(() => undefined);
          await cleanup();
        }
      },
      { live: true, ...options } as O,
    );
}

/**
 * What the runs of a case queued for the agent to tell the eval user (notices.ts): a
 * reminder, a research summary, an app answer. A run never speaks; it writes a notice row
 * and wakes the page, so the page's inbox is stubbed (nothing to wake) and the rows are
 * read back from Supabase. Call at the top level of the suite file.
 */
export function recordClientNotices() {
  beforeEach(() => {
    installStubClientInbox();
  });
  return {
    /** The text of every notice queued for the eval user, oldest first. */
    said: async () =>
      (await db<{ text: string }[]>(`/notices?${mine()}&select=text&order=created_at`)).map(
        (n) => n.text,
      ),
  };
}
