import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { COMPOSIO_BASE_URL } from "@alexkroman1/aai/experimental";
import { type StubClientInbox, stubClientInbox, stubSpeech } from "@alexkroman1/aai/testing";
import type { EvalSession, EvalWorkflows } from "@alexkroman1/aai-runtime/eval";
import { evalNetwork } from "@alexkroman1/aai-runtime/testing/vitest";
import { afterAll, afterEach, beforeAll, onTestFinished } from "vitest";
import { apps } from "./apps.ts";
import { dailyPath } from "./memory.ts";
import PER_USER_TABLES from "./supabase/per-user-tables.json" with { type: "json" };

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
const env = { ...envFile("./.env"), ...process.env } as Record<string, string | undefined>;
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
  Object.keys(envFile("./.env.example"))
    .filter((k) => env[k])
    .map((k) => [k, env[k] as string]),
);
export const SUPABASE_URL = (env.SUPABASE_URL ?? "").replace(/\/+$/, "");
const SECRET = env.SUPABASE_SECRET_KEY ?? "";
export const SUPABASE_HOST = SUPABASE_URL ? new URL(SUPABASE_URL).hostname : "supabase.invalid";

/** This run's tenant: unique, so a run never reads another's rows. */
export const EVAL_CLIENT = `u_eval_${randomBytes(6).toString("hex")}`;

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

const mine = `client_id=eq.${EVAL_CLIENT}`;

/** Write a memory file for the eval tenant. */
export async function seedFile(path: string, content: string): Promise<void> {
  await db("/memory_files?on_conflict=client_id,path", {
    method: "POST",
    prefer: "resolution=merge-duplicates,return=minimal",
    body: { client_id: EVAL_CLIENT, path, content },
  });
}

export async function readFile(path: string): Promise<string | undefined> {
  const rows = await db<{ content: string }[]>(
    `/memory_files?${mine}&path=eq.${encodeURIComponent(path)}&select=content`,
  );
  return rows[0]?.content;
}

export async function seedProfile(fields: Record<string, string>): Promise<void> {
  await db("/profile?on_conflict=client_id,key", {
    method: "POST",
    prefer: "resolution=merge-duplicates,return=minimal",
    body: Object.entries(fields).map(([key, value]) => ({ client_id: EVAL_CLIENT, key, value })),
  });
}

export async function readProfile(): Promise<Record<string, string>> {
  const rows = await db<{ key: string; value: string }[]>(`/profile?${mine}&select=key,value`);
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

/** Every row the eval tenant wrote, everywhere. */
export async function cleanup(): Promise<void> {
  // The same list the tenancy guard checks (scripts/guards.mjs), so a new table is both.
  for (const table of PER_USER_TABLES) {
    await db(`/${table}?${mine}`, { method: "DELETE" }).catch((err: unknown) =>
      console.warn(`cleanup ${table}: ${String(err)}`),
    );
  }
}

/** Delete this tenant's rows between cases that must start from nothing. */
export async function reset(...tables: string[]): Promise<void> {
  for (const t of tables) await db(`/${t}?${mine}`, { method: "DELETE" });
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
export function network({ openWeb = false }: { openWeb?: boolean } = {}) {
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
export type CaseFn<C, O> = (name: string, body: (ctx: C) => Promise<void>, options?: O) => void;

/**
 * describeEval's `test`, made safe to fail. A body that throws skips its own finish()
 * and reset(), and the runtime then closes the engine WITHOUT settling (it drains only
 * for `steps` suites), so the case's runs — the memorize run remember starts — keep
 * writing this tenant's rows into the next case. On a failure, settle them and wipe the
 * rows here; every case seeds its own.
 */
export function settleOnFailure<C extends CaseContext, O>(evalTest: CaseFn<C, O>): CaseFn<C, O> {
  return (name, body, options) =>
    evalTest(
      name,
      async (ctx) => {
        try {
          await body(ctx);
        } catch (err) {
          await finish(ctx.session, ctx.workflows).catch(() => undefined);
          await cleanup();
          throw err;
        }
      },
      options,
    );
}

/** Today's daily note path, as the agent names it. */
export function todayNote(at = new Date()): string {
  return dailyPath(at);
}

/**
 * What a run says on the user's client (`ctx.sayOnClient`: a reminder, a research
 * summary, an app answer) goes through a synthesizer and the client's inbox, both served
 * only by a real host. Published for the suite: an inbox that records every notice, so a
 * case can read what was said and to whom. Call at the top level of the suite file.
 */
export function recordClientNotices() {
  let inbox: StubClientInbox;
  beforeAll(() => {
    inbox = stubClientInbox();
  });
  afterAll(() => inbox.restore());
  afterEach(() => {
    inbox.calls.length = 0;
  });
  return {
    /**
     * Publish silent speech (an eval can't hear) for THIS case. Called in the body, after
     * the session opened: the case's workflow engine publishes its own (empty) speech slot
     * when it opens, which would replace one published any earlier.
     */
    voice() {
      const synth = stubSpeech();
      onTestFinished(synth.restore);
    },
    /** What the runs of this case said on the eval user's client. */
    said: () =>
      inbox.calls.filter((c) => c.clientId === EVAL_CLIENT).map((c) => JSON.stringify(c.notice)),
  };
}
