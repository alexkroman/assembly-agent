import type {
  FetchRouteHandler,
  FetchRouteRequest,
  StubFetchRoutes,
} from "@alexkroman1/aai/testing";
import { installFetchRoutes } from "./test-fetch.ts";

// A tiny in-memory PostgREST for specs: tables as row arrays, the filters this agent
// uses (eq., in.(…), like. with *, is.null), order, limit, upsert on POST and DELETE. Enough to
// run memory.ts, the dream and the tools against real reads and writes, and to check
// that every request is scoped to one user's client_id.

export const SUPABASE_ENV = {
  SUPABASE_URL: "http://supabase.test",
  SUPABASE_SECRET_KEY: "sb-test",
} as const;

type Row = Record<string, unknown>;

/** Columns PostgREST computes (memory_files.chars is generated). */
function computed(table: string, row: Row): Row {
  return table === "memory_files" ? { ...row, chars: String(row.content ?? "").length } : row;
}

function parseList(raw: string): string[] {
  const inner = raw.replace(/^\(|\)$/g, "");
  return inner.split(",").map((v) => v.trim().replace(/^"|"$/g, ""));
}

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
    if (op === "like") {
      const re = new RegExp(`^${arg.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
      if (!re.test(cell)) return false;
    }
  }
  return true;
}

/** A request header, whatever case it was sent in. */
function header(req: FetchRouteRequest, name: string): string {
  const hit = Object.entries(req.headers).find(([k]) => k.toLowerCase() === name);
  return hit?.[1] ?? "";
}

export type FakeSupabase = {
  tables: Record<string, Row[]>;
  net: StubFetchRoutes;
  /** Every request to a table, as `METHOD /table?query`. */
  requests(): string[];
};

/**
 * Install the fake as fetch, seeded with `tables`. `others` answer whatever else the code
 * under test calls (a `stubGatewayRoute(...).route` for the model, say), tried first.
 */
export function installFakeSupabase(
  seed: Record<string, Row[]> = {},
  others: readonly FetchRouteHandler[] = [],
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
      return { body: out };
    }
    if (req.method === "POST") {
      const conflict = (p.get("on_conflict") ?? "").split(",").filter(Boolean);
      const body = req.json as Row | Row[];
      for (const row of Array.isArray(body) ? body : [body]) {
        const i = conflict.length
          ? rows.findIndex((r) => conflict.every((c) => r[c] === row[c]))
          : -1;
        if (i >= 0) rows[i] = { ...rows[i], ...row };
        else rows.push({ ...row });
      }
      return { status: 201, body: Array.isArray(body) ? body : [body] };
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
      tables[table] = rows.filter((r) => !matches(r, p));
      return { status: 204 };
    }
  };
  const net = installFetchRoutes([
    ...others,
    (req) => (req.host === "supabase.test" ? handle(req) : undefined),
  ]);
  return {
    tables,
    net,
    requests: () =>
      net.hits
        .filter((h) => h.host === "supabase.test")
        .map((h) => `${h.method} ${h.pathname.replace("/rest/v1", "")}${new URL(h.url).search}`),
  };
}
