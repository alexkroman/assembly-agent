-- What background runs have to tell a user (agent notices.ts): a reminder coming due, a
-- finished job, a call's outcome, a watch or alert firing. A run queues a row here and
-- never speaks; the live agent words each one and marks it told (routes.ts
-- POST /announce), when it arrives while their orb is on or at the next orb start.
-- service_role only, like every other table here.

create table public.notices (
  client_id text not null check (client_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  -- The delivery id: a retried step queues the same notice again, which is a no-op.
  id text not null check (length(id) between 1 and 200),
  event text not null check (event ~ '^[a-z]{1,32}$'),
  text text not null check (length(text) between 1 and 2000),
  data jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  -- Past this it is no longer worth saying (a live call's progress).
  expires_at timestamptz,
  told_at timestamptz,
  primary key (client_id, id)
);
create index notices_untold on public.notices (client_id, created_at) where told_at is null;

alter table public.notices enable row level security;
revoke all on public.notices from anon, authenticated;
grant select, insert, update, delete on public.notices to service_role;
