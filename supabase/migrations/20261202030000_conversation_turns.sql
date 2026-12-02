-- What was actually SAID, searchable (agent tools/search_memory.ts). A daily note keeps
-- ~120 words per conversation, so "what was the name of that place you found?" is often
-- summarized away; the lines themselves are copied here by the after-conversation run
-- (workflows/memorize.ts) as it reads them, and searched with full text like the notes.
-- `day` is the daily note the conversation belongs to: deleting that note on the page
-- forgets its lines too (routes.ts). service_role only, like every other table here.

create table public.conversation_turns (
  client_id text not null check (client_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  session_id text not null,
  at timestamptz not null,
  role text not null check (role in ('user', 'assistant')),
  text text not null check (length(text) between 1 and 2000),
  day text not null check (day ~ '^memory/\d{4}-\d{2}-\d{2}\.md$'),
  search tsvector generated always as (to_tsvector('english', text)) stored,
  -- A retried run inserts the same lines again: the key makes that a no-op.
  primary key (client_id, session_id, at, role)
);
create index conversation_turns_search on public.conversation_turns using gin (search);
create index conversation_turns_by_day on public.conversation_turns (client_id, day);

alter table public.conversation_turns enable row level security;
revoke all on public.conversation_turns from anon, authenticated;
grant select, insert, update, delete on public.conversation_turns to service_role;

-- The best-matching lines of ONE user's conversations, each with the line before it in
-- the same conversation (usually the question a found answer was to).
create function public.search_turns(p_client_id text, p_query text, p_limit int default 5)
returns table (
  session_id text, day text, at timestamptz, role text, text text,
  before_role text, before text
)
language sql
stable
set search_path = public
as $$
  with q as (select websearch_to_tsquery('english', p_query) as q),
  hits as (
    select t.*, ts_rank(t.search, q.q) as rank
      from public.conversation_turns t, q
     where t.client_id = p_client_id
       and t.search @@ q.q
     order by rank desc, t.at desc
     limit least(greatest(p_limit, 1), 10)
  )
  select h.session_id, h.day, h.at, h.role, h.text, p.role, p.text
    from hits h
    left join lateral (
      select prev.role, prev.text
        from public.conversation_turns prev
       where prev.client_id = h.client_id
         and prev.session_id = h.session_id
         and prev.at < h.at
       order by prev.at desc
       limit 1
    ) p on true
   order by h.rank desc, h.at desc;
$$;

revoke execute on function public.search_turns from public, anon, authenticated;
grant execute on function public.search_turns to service_role;
