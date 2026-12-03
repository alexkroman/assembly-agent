-- Each user's own AssemblyAI API key, the one their voice sessions and background runs
-- are billed to (assemblyai-keys.mjs). Signing in with AssemblyAI grants this app the
-- `aai:api` scope; the server trades that access token for the connection's API key
-- (POST /api/v2/oauth/api-key) and keeps the refresh token so it can mint the next key
-- before this one rotates, the way the Blurt app does. Signing out revokes the grant and
-- deletes the row. Nothing here ever reaches a browser: service_role only, like every
-- other table here.

create table public.assemblyai_connections (
  client_id text primary key check (client_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  api_key text not null check (length(api_key) between 1 and 512),
  -- When the key stops working, and from when an exchange mints the next one. Either
  -- may be absent when the exchange did not say.
  api_key_expires_at timestamptz,
  api_key_rotates_at timestamptz,
  -- The AssemblyAI refresh token: a three-month sliding grant. Null when the sign-in
  -- returned none, in which case the key cannot be renewed and the user signs in again.
  refresh_token text check (refresh_token is null or length(refresh_token) between 1 and 4096),
  updated_at timestamptz not null default now()
);

alter table public.assemblyai_connections enable row level security;
revoke all on public.assemblyai_connections from anon, authenticated;
grant select, insert, update, delete on public.assemblyai_connections to service_role;
