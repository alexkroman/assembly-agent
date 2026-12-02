-- assembly-agent's whole schema. Every row belongs to one signed-in user, keyed by
-- `client_id`: the id server.mjs puts on each of that user's requests ("u_" + their
-- auth.users id, dash-free). Only the agent's secret key (service_role) is granted these
-- tables, and each has RLS on with no policies: the publishable key sees nothing.

-- --- Memory: Markdown files, Muse-style (agent memory.ts) ------------------------------
-- SOUL.md, IDENTITY.md, USER.md, MEMORY.md and memory/YYYY-MM-DD.md, edited on the page
-- and by the agent.
create table public.memory_files (
  client_id text not null check (client_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  path text not null check (
    path ~ '^(SOUL|IDENTITY|USER|MEMORY)\.md$' or path ~ '^memory/\d{4}-\d{2}-\d{2}\.md$'
  ),
  content text not null check (length(content) <= 20000),
  chars int generated always as (length(content)) stored,
  updated_at timestamptz not null default now(),
  primary key (client_id, path)
);

-- How much of each session the after-conversation "dream" has written into its daily
-- note, so a resumed session is added to rather than repeated (workflows/memorize.ts).
create table public.memory_sessions (
  client_id text not null,
  session_id text not null,
  through_event int not null,
  day text not null,
  updated_at timestamptz not null default now(),
  primary key (client_id, session_id)
);

-- --- Profile: the few exact facts tools act on (agent profile.ts) ----------------------
create table public.profile (
  client_id text not null check (client_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  key text not null check (key ~ '^[a-z][a-z_]{0,39}$'),
  value text not null check (length(value) between 1 and 500),
  updated_at timestamptz not null default now(),
  primary key (client_id, key)
);

-- A number someone asked to be texted at, and the code texted to it. It becomes their
-- profile's `phone` only when the code is said back (agent tools/confirm_phone.ts).
create table public.phone_verification (
  id bigint generated always as identity primary key,
  client_id text not null check (client_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  phone text not null,
  code_sha256 text not null,
  attempts int not null default 0,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index phone_verification_client_created
  on public.phone_verification (client_id, created_at);

-- --- Calls placed for a user (agent calls.ts, the ../caller agent) ---------------------
create table public.calls (
  id text primary key,                    -- also the Twilio <Parameter name="call">
  client_id text not null,                -- who asked, and is told the outcome
  session_id text not null,               -- the session the draft was made in
  to_number text not null check (to_number ~ '^\+[1-9][0-9]{7,14}$'),
  callee text not null check (length(callee) between 1 and 120),
  goal text not null check (length(goal) between 1 and 1000),
  may_agree text not null default '',     -- what the agent may accept on their behalf
  must_not text not null default '',      -- beyond the fixed guardrails
  owner_name text not null default '',
  status text not null default 'draft'
    check (status in ('draft', 'approved', 'dialing', 'in_progress', 'ended', 'failed', 'expired')),
  twilio_sid text,
  call_session_id text unique,
  transcript jsonb not null default '[]',
  outcome text,
  error text,
  created_at timestamptz not null default now(),
  approved_at timestamptz,
  ended_at timestamptz
);
create index calls_by_client on public.calls (client_id, created_at desc);

create function public.append_call_turn(p_session_id text, p_role text, p_text text)
returns void
language sql
set search_path = public
as $$
  update public.calls
    set transcript = transcript || jsonb_build_array(
      jsonb_build_object('role', p_role, 'text', left(p_text, 2000), 'at', now()))
    where call_session_id = p_session_id and jsonb_array_length(transcript) < 400;
$$;
revoke execute on function public.append_call_turn from public, anon, authenticated;
grant execute on function public.append_call_turn to service_role;

-- Server-wide settings (not per user): e.g. caller_url, where the calling agent answers.
create table public.settings (
  key text primary key check (key ~ '^[a-z][a-z_]{0,39}$'),
  value text not null,
  updated_at timestamptz not null default now()
);

-- --- Apps: Composio sessions, watches and their events (agent apps.ts, watches.ts) -----
create table public.composio_sessions (
  client_id text not null,
  kind text not null check (kind in ('voice', 'background')),
  session_id text not null,
  created_at timestamptz not null default now(),
  primary key (client_id, kind)
);
create table public.app_watches (
  trigger_id text primary key,
  client_id text not null,
  app text not null,
  trigger_slug text not null,
  instruction text not null,
  created_at timestamptz not null default now()
);
create index app_watches_client on public.app_watches (client_id, created_at);
create table public.app_events (
  event_id text primary key,
  trigger_id text not null,
  received_at timestamptz not null default now()
);

-- --- Access: the agent's secret key only ------------------------------------------------
alter table public.memory_files enable row level security;
alter table public.memory_sessions enable row level security;
alter table public.profile enable row level security;
alter table public.phone_verification enable row level security;
alter table public.calls enable row level security;
alter table public.settings enable row level security;
alter table public.composio_sessions enable row level security;
alter table public.app_watches enable row level security;
alter table public.app_events enable row level security;

revoke all on all tables in schema public from anon, authenticated;
grant select, insert, update, delete on
  public.memory_files, public.memory_sessions, public.profile, public.phone_verification,
  public.calls, public.settings, public.composio_sessions, public.app_watches,
  public.app_events
to service_role;
