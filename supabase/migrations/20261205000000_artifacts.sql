-- Artifacts (agent artifacts.ts): things the assistant builds for one person to open
-- and keep — a web page or small app, a printable document, a Markdown file, a CSV
-- spreadsheet or another plain file. Built in the background by a run
-- (workflows/artifact.ts), served to their owner only, under a sandboxing CSP
-- (server.mjs), and listed, opened and deleted from the page. service_role only, like
-- every other table here.

create table public.artifacts (
  client_id text not null check (client_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  slug text not null check (slug ~ '^[a-z0-9][a-z0-9-]{0,47}$'),
  kind text not null check (kind in ('page', 'document', 'markdown', 'spreadsheet', 'other')),
  extension text not null check (extension ~ '^[a-z0-9]{1,8}$'),
  name text not null check (length(name) between 1 and 80),
  request text not null check (length(request) between 1 and 4000),
  status text not null check (status in ('building', 'ready', 'failed')),
  content text not null default '' check (length(content) <= 300000),
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (client_id, slug)
);
create index artifacts_by_update on public.artifacts (client_id, updated_at);

alter table public.artifacts enable row level security;
revoke all on public.artifacts from anon, authenticated;
grant select, insert, update, delete on public.artifacts to service_role;
