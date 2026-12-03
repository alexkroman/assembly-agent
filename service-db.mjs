// The agent's Supabase, as its service role (SUPABASE_SECRET_KEY), for the server's own
// writes outside any agent ctx: the sign-in email (server.mjs) and each user's AssemblyAI
// key (assemblyai-keys.mjs). The agent's own queries go through supabase.ts instead.

import { PostgrestClient } from "@supabase/postgrest-js";

/** A PostgREST client for `supabaseUrl`'s REST API, authenticated as the service role. */
export function serviceDb({ supabaseUrl, secretKey }) {
  return new PostgrestClient(`${supabaseUrl.replace(/\/+$/, "")}/rest/v1`, {
    headers: { apikey: secretKey, authorization: `Bearer ${secretKey}` },
  });
}
