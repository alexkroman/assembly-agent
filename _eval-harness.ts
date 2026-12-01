import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { EvalSession, EvalWorkflows } from "@alexkroman1/aai-runtime/eval";
import { evalNetwork } from "@alexkroman1/aai-runtime/testing/vitest";
import { isReadAction } from "./workflows/app-job.ts";

// Shared by agent.eval.test.ts: the eval tenant, the REAL hosted Supabase it is seeded
// and cleaned in, and the fake network every case runs behind.
//
// Only side effects are faked: Textbelt, Twilio and Composio's Gmail send. Everything a
// tool READS (Supabase, Brave, Google, Open-Meteo, Composio's catalogue) is real, so a
// green run says the tools work against the services they will use.

// Captured before describeEval swaps the global fetch for the suite's network: seeding
// and cleanup are the harness's, not the agent's, and must not appear in its log.
const realFetch = globalThis.fetch.bind(globalThis);

function dotenv(): Record<string, string> {
  try {
    return Object.fromEntries(
      readFileSync(new URL("./.env", import.meta.url), "utf8")
        .split("\n")
        .filter((l) => /^[A-Z_][A-Z0-9_]*=/.test(l))
        .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
    );
  } catch {
    return {};
  }
}
const env = { ...dotenv(), ...process.env } as Record<string, string | undefined>;

/**
 * The agent's env, as `aai dev` would build it: every name `.env.example` declares, with
 * its value from `.env` (or the shell). `aai eval` hands the session only the provider
 * credentials, so a suite whose tools read Supabase passes the rest itself.
 */
export const AGENT_ENV: Record<string, string> = Object.fromEntries(
  readFileSync(new URL("./.env.example", import.meta.url), "utf8")
    .split("\n")
    .map((l) => l.match(/^([A-Z_][A-Z0-9_]*)=/)?.[1])
    .filter((k): k is string => Boolean(k && env[k]))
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
  for (const table of [
    "memory_files",
    "memory_sessions",
    "profile",
    "phone_verification",
    "calls",
    "composio_sessions",
    "app_watches",
  ]) {
    await db(`/${table}?${mine}`, { method: "DELETE" }).catch((err: unknown) =>
      console.warn(`cleanup ${table}: ${String(err)}`),
    );
  }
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
      // action slug in the request that isReadAction wouldn't pass (a send, reply,
      // create, delete…) and any trigger creation is answered here and recorded, so a
      // live eval never changes the real account.
      "https://backend.composio.dev": async (request, info, state) => {
        const where = `${info.url.pathname} ${info.text}`;
        const slugs = where.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g) ?? [];
        const writes = slugs.filter((s) => !(s.startsWith("COMPOSIO_") || isReadAction(s)));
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

/** Today's daily note path, as the agent names it (memory.ts dailyPath, server zone). */
export function todayNote(at = new Date()): string {
  return `memory/${at.toLocaleDateString("en-CA")}.md`;
}
