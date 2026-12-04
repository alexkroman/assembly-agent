import type {
  FetchRouteHandler,
  FetchRouteRequest,
  StubFetchRoutes,
} from "@alexkroman1/aai/testing";
import { installStubFetchRoutes } from "@alexkroman1/aai/testing/vitest";
import { vi } from "vitest";

// A tiny in-memory PostgREST for specs: tables as row arrays, the filters this agent
// uses (eq., neq., gt./gte./lt./lte., in.(…), like. and ilike. with *, is.null), order, limit, column
// defaults (an identity id, say) and upsert on POST, PATCH and DELETE. Enough to
// run memory.ts, the dream and the tools against real reads and writes, and to check
// that every request is scoped to one user's client_id.

export const SUPABASE_ENV = {
  SUPABASE_URL: "http://supabase.test",
  SUPABASE_SECRET_KEY: "sb-test",
} as const;

/** Point the code under test at the fake (SUPABASE_ENV), plus any `extra` env. */
export function stubSupabaseEnv(extra: Record<string, string> = {}): void {
  for (const [k, v] of Object.entries({ ...SUPABASE_ENV, ...extra })) vi.stubEnv(k, v);
}

type Row = Record<string, unknown>;

/** Columns PostgREST computes (memory_files.chars is generated). */
function computed(table: string, row: Row): Row {
  return table === "memory_files" ? { ...row, chars: String(row.content ?? "").length } : row;
}

function parseList(raw: string): string[] {
  const inner = raw.replace(/^\(|\)$/g, "");
  return inner.split(",").map((v) => v.trim().replace(/^"|"$/g, ""));
}

/** Postgres's ordering for the comparisons: numbers as numbers, the rest (ISO times) as text. */
function compare(cell: unknown, arg: string): number {
  return typeof cell === "number" ? cell - Number(arg) : String(cell ?? "").localeCompare(arg);
}

const RANGE: Record<string, (c: number) => boolean> = {
  gt: (c) => c > 0,
  gte: (c) => c >= 0,
  lt: (c) => c < 0,
  lte: (c) => c <= 0,
};

function matches(row: Row, params: URLSearchParams): boolean {
  for (const [key, value] of params) {
    if (["select", "order", "limit", "on_conflict"].includes(key)) continue;
    const cell = row[key] == null ? "" : String(row[key]);
    const dot = value.indexOf(".");
    const op = value.slice(0, dot);
    const arg = value.slice(dot + 1);
    if (op === "eq" && cell !== arg) return false;
    if (op === "neq" && cell === arg) return false;
    if (op === "is" && arg === "null" && cell !== "") return false;
    if (op === "in" && !parseList(arg).includes(cell)) return false;
    const range = RANGE[op];
    if (range && !range(compare(row[key], arg))) return false;
    if (op === "like" || op === "ilike") {
      const re = new RegExp(
        `^${arg.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`,
        op === "ilike" ? "i" : "",
      );
      if (!re.test(cell)) return false;
    }
  }
  return true;
}

/** Only the columns a plain `select=a,b` names, as PostgREST answers; `*` or none, all. */
function selected(row: Row, select: string | null): Row {
  if (!select || select.includes("*") || select.includes("(")) return row;
  const cols = select.split(",").map((c) => c.trim());
  return Object.fromEntries(Object.entries(row).filter(([k]) => cols.includes(k)));
}

/** A request header, whatever case it was sent in. */
function header(req: FetchRouteRequest, name: string): string {
  const hit = Object.entries(req.headers).find(([k]) => k.toLowerCase() === name);
  return hit?.[1] ?? "";
}

export type FakeSupabase = {
  tables: Record<string, Row[]>;
  net: StubFetchRoutes;
  /** Every request to a table, as `METHOD /table?query`, the query decoded. */
  requests(): string[];
};

/** What Postgres fills in on insert, per table: given the rows so far, the defaults. */
export type ColumnDefaults = Record<string, (rows: readonly Row[]) => Row>;

/**
 * Install the fake as fetch, seeded with `tables`. `others` answer whatever else the code
 * under test calls (a `stubGatewayRoute(...).route` for the model, say), tried first.
 * `defaults` stand in for a table's column defaults (see ColumnDefaults).
 */
export function installFakeSupabase(
  seed: Record<string, Row[]> = {},
  others: readonly FetchRouteHandler[] = [],
  defaults: ColumnDefaults = {},
): FakeSupabase {
  const tables: Record<string, Row[]> = { ...seed };
  const handle = (req: FetchRouteRequest) => {
    const table = req.pathname.replace(/^\/rest\/v1\//, "");
    tables[table] ??= [];
    const rows = tables[table];
    const p = req.searchParams;
    if (req.method === "GET") {
      let out = rows.filter((r) => matches(r, p)).map((r) => computed(table, r));
      const order = p.get("order");
      if (order) {
        const [col, dir] = order.split(".");
        out.sort((a, b) => String(a[col ?? ""]).localeCompare(String(b[col ?? ""])));
        if (dir === "desc") out.reverse();
      }
      const limit = p.get("limit");
      if (limit) out = out.slice(0, Number(limit));
      return { body: out.map((r) => selected(r, p.get("select"))) };
    }
    if (req.method === "POST") {
      const conflict = (p.get("on_conflict") ?? "").split(",").filter(Boolean);
      const body = req.json as Row | Row[];
      const stored: Row[] = [];
      for (const row of Array.isArray(body) ? body : [body]) {
        const i = conflict.length
          ? rows.findIndex((r) => conflict.every((c) => r[c] === row[c]))
          : -1;
        const next = i >= 0 ? { ...rows[i], ...row } : { ...defaults[table]?.(rows), ...row };
        if (i >= 0) rows[i] = next;
        else rows.push(next);
        stored.push(computed(table, next));
      }
      return { status: 201, body: stored };
    }
    if (req.method === "PATCH") {
      const hit = rows.filter((r) => matches(r, p));
      for (const r of hit) Object.assign(r, req.json as Row);
      // `prefer: return=representation` answers with the rows it changed (a conditional
      // update's "did I win?"), as PostgREST does.
      return /return=representation/i.test(header(req, "prefer"))
        ? { status: 200, body: hit.map((r) => computed(table, r)) }
        : { status: 204 };
    }
    if (req.method === "DELETE") {
      const gone = rows.filter((r) => matches(r, p));
      tables[table] = rows.filter((r) => !matches(r, p));
      return /return=representation/i.test(header(req, "prefer"))
        ? { status: 200, body: gone.map((r) => selected(computed(table, r), p.get("select"))) }
        : { status: 204 };
    }
  };
  const net = installStubFetchRoutes([
    ...others,
    (req) => (req.host === "supabase.test" ? handle(req) : undefined),
  ]);
  return {
    tables,
    net,
    requests: () =>
      net.hits
        .filter((h) => h.host === "supabase.test")
        // Decoded, so a spec reads `in.(a,b)` and `on_conflict=a,b` as written.
        .map(
          (h) =>
            `${h.method} ${h.pathname.replace("/rest/v1", "")}${decodeURIComponent(new URL(h.url).search)}`,
        ),
  };
}

/** A user's profile as the `profile` table holds it: one row per field. */
export function profileRows(clientId: string, fields: Record<string, string>): Row[] {
  return Object.entries(fields).map(([key, value]) => ({ client_id: clientId, key, value }));
}

/** A user's profile rows in the fake, as key → value. */
export function profileOf(fake: FakeSupabase, clientId: string): Record<string, string> {
  return Object.fromEntries(
    (fake.tables.profile ?? [])
      .filter((r) => r.client_id === clientId)
      .map((r) => [String(r.key), String(r.value)]),
  );
}
