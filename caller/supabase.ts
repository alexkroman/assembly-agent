import { requireEnv } from "@alexkroman1/aai";
import type { EnvContext } from "@alexkroman1/aai/step";
import { HttpError, isRecord, safeJsonParse } from "@alexkroman1/aai/utils";
import { PostgrestClient } from "@supabase/postgrest-js";

// The speaker's local Supabase (../supabase/): the calls table, where the speaker writes an
// approved call and this agent reads it and writes back the transcript and outcome. The
// same query builder as ../supabase.ts (@supabase/postgrest-js); a separate project, so
// its own copy. This agent has no user: it reaches the one call it was dialed for, by
// that call's id or its own session id.
//
// SUPABASE_URL and SUPABASE_SECRET_KEY come from `supabase status` (API_URL and
// SECRET_KEY). The secret key bypasses RLS, which is on for every table with no policies.

/**
 * The fetch the query builder uses: the global one when it is called (so a spec's stub
 * answers), cancelled with the caller's `signal`, and a refusal thrown as an HttpError
 * reading "Supabase <status>: …" (PostgREST's refusal is { message, details, hint, code }).
 */
function fetchFor(signal: AbortSignal | undefined): typeof fetch {
  return async (input, init) => {
    const res = await globalThis.fetch(input, signal && !init?.signal ? { ...init, signal } : init);
    if (res.ok) return res;
    // A body that fails mid-read is the network failure it is, thrown as it comes.
    const text = await res.text();
    const parsed = text === "" ? undefined : safeJsonParse(text);
    const said =
      isRecord(parsed) && typeof parsed.message === "string" && parsed.message.trim()
        ? parsed.message.trim()
        : text.trim().slice(0, 200);
    throw new HttpError(
      res.status,
      `Supabase ${res.status}${said ? `: ${said}` : ""}`,
      parsed ?? (text || undefined),
    );
  };
}

/** The query builder over this env's Supabase. */
export function db(ctx: EnvContext): PostgrestClient {
  const url = requireEnv(ctx, "SUPABASE_URL").replace(/\/+$/, "");
  const key = requireEnv(ctx, "SUPABASE_SECRET_KEY");
  return new PostgrestClient(`${url}/rest/v1`, {
    headers: { apikey: key, authorization: `Bearer ${key}` },
    fetch: fetchFor(ctx.signal),
    retry: false,
  });
}

/**
 * A query's rows, typed as `T`, or its refusal thrown as an HttpError. Every query goes
 * through here: awaited bare, the builder would hand a refusal back as data instead.
 * A query that answers nothing (a PATCH without `.select()`) resolves null.
 */
export async function run<T = unknown>(query: {
  throwOnError(): PromiseLike<{ data: unknown }>;
}): Promise<T> {
  return (await query.throwOnError()).data as T;
}
