import { requireEnv } from "@alexkroman1/aai";
import type { EnvContext } from "@alexkroman1/aai/step";
import { HttpError, isRecord, safeJsonParse } from "@alexkroman1/aai/utils";
import { PostgrestClient } from "@supabase/postgrest-js";

// The local Supabase stack (`make supabase`, ../supabase/): the household profile and
// the compacted conversation history, through its REST API (PostgREST), queried with
// Supabase's own query builder (@supabase/postgrest-js, the `.from()` half of
// supabase-js). Beside agent.ts, not in tools/, because every file there must be a tool.
//
// SUPABASE_URL and SUPABASE_SECRET_KEY come from `supabase status` (API_URL and
// SECRET_KEY). The secret key bypasses RLS, and every table has RLS on with no
// policies, so this key is the only thing that can read them.
//
// Tenancy: a per-user table is reached through `forUser`, which filters every read,
// update and delete to one user's client_id and stamps it on every row written. The
// `tenancy` guard (scripts/guards.mjs) refuses `db(…).from("<per-user table>")` anywhere
// else, except the lookups by an unguessable id it lists.

/** Whose rows: the env, plus the signed-in user they belong to (their client id). */
export type Owned = EnvContext & { clientId: string };

/** `ctx` as the rows of `clientId`. */
export function owned(ctx: EnvContext, clientId: string): Owned {
  return { env: ctx.env, clientId };
}

/** PostgREST's refusal ({ message, details, hint, code }), as the one sentence to report. */
function refusalMessage(status: number, text: string): { message: string; body: unknown } {
  const parsed = text === "" ? undefined : safeJsonParse(text);
  const body = parsed ?? (text === "" ? undefined : text);
  const said =
    isRecord(parsed) && typeof parsed.message === "string" && parsed.message.trim()
      ? parsed.message.trim()
      : text.trim().slice(0, 200);
  return { message: `Supabase ${status}${said ? `: ${said}` : ""}`, body };
}

/**
 * The fetch the query builder uses: the global one when it is called (so a spec's stub
 * answers), cancelled with the caller's `signal`, and a refusal thrown as an HttpError
 * reading "Supabase <status>: …". With `run`'s throwOnError, the builder rethrows what
 * fetch throws unchanged, so a refusal, a network failure and an abort all reach the
 * caller as they are.
 */
function fetchFor(signal: AbortSignal | undefined): typeof fetch {
  return async (input, init) => {
    const res = await globalThis.fetch(input, signal && !init?.signal ? { ...init, signal } : init);
    if (res.ok) return res;
    // A body that fails mid-read is the network failure it is, thrown as it comes.
    const text = await res.text();
    const { message, body } = refusalMessage(res.status, text);
    throw new HttpError(res.status, message, body);
  };
}

/** The query builder over this env's Supabase. Use `forUser` for a per-user table. */
export function db(ctx: EnvContext): PostgrestClient {
  const url = requireEnv(ctx, "SUPABASE_URL").replace(/\/+$/, "");
  const key = requireEnv(ctx, "SUPABASE_SECRET_KEY");
  return new PostgrestClient(`${url}/rest/v1`, {
    headers: { apikey: key, authorization: `Bearer ${key}` },
    fetch: fetchFor(ctx.signal),
    // A workflow step retries a failed step itself; a tool answers now or not at all.
    retry: false,
  });
}

/**
 * A query's rows, typed as `T`, or its failure thrown (see fetchFor). Every query goes
 * through here: awaited bare, the builder would hand a refusal back as data instead.
 * A query that answers nothing (an insert or delete without `.select()`) resolves null.
 */
export async function run<T = unknown>(query: {
  throwOnError(): PromiseLike<{ data: unknown }>;
}): Promise<T> {
  return (await query.throwOnError()).data as T;
}

/** The tables whose every row belongs to one user (supabase/per-user-tables.json). */
export type PerUserTable =
  | "memory_files"
  | "memory_sessions"
  | "profile"
  | "phone_verification"
  | "composio_sessions"
  | "app_watches"
  | "calls"
  | "conversation_turns"
  | "notices";

type Row = Record<string, unknown>;

/**
 * One user's rows of `table`: every select, update and delete filtered to their
 * client_id, and every insert and upsert stamped with it (overwriting any other). The
 * one way into a per-user table, so a query can't reach another user's rows.
 */
export function forUser(ctx: Owned, table: PerUserTable) {
  const from = () => db(ctx).from(table);
  const mine = { client_id: ctx.clientId };
  const stamp = (rows: Row | readonly Row[]) =>
    Array.isArray(rows) ? rows.map((r: Row) => ({ ...r, ...mine })) : { ...rows, ...mine };
  return {
    select: (columns = "*") => from().select(columns).eq("client_id", ctx.clientId),
    update: (values: Row) => from().update(values).eq("client_id", ctx.clientId),
    delete: () => from().delete().eq("client_id", ctx.clientId),
    insert: (rows: Row | readonly Row[]) => from().insert(stamp(rows)),
    upsert: (
      rows: Row | readonly Row[],
      options: { onConflict: string; ignoreDuplicates?: boolean },
    ) => from().upsert(stamp(rows), options),
  };
}
