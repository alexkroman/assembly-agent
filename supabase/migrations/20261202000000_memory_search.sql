-- Search over a user's memory files (agent tools/search_memory.ts): "when did I mention
-- the plumber?" without knowing the day. A generated full-text vector per file, a GIN
-- index over it, and one function that searches ONE user's files and returns the best
-- matches with a highlighted snippet. service_role only, like every other table here.

alter table public.memory_files
  add column search tsvector
  generated always as (to_tsvector('english', path || ' ' || content)) stored;

create index memory_files_search on public.memory_files using gin (search);

create function public.search_memory(p_client_id text, p_query text, p_limit int default 5)
returns table (path text, snippet text, rank real)
language sql
stable
set search_path = public
as $$
  select f.path,
         ts_headline('english', f.content, q, 'MaxWords=30, MinWords=10, MaxFragments=2'),
         ts_rank(f.search, q)
    from public.memory_files f,
         websearch_to_tsquery('english', p_query) q
   where f.client_id = p_client_id
     and f.search @@ q
   order by ts_rank(f.search, q) desc, f.path desc
   limit least(greatest(p_limit, 1), 10);
$$;

revoke execute on function public.search_memory from public, anon, authenticated;
grant execute on function public.search_memory to service_role;
