-- The aai runtime creates its own tables in public when the server boots, after these
-- migrations ran: the session event log (every conversation, tool results included),
-- aai_client_sessions, aai_session_state and the workflow tables (runs with their
-- inputs, steps with their outputs). Supabase's default privileges give anon and
-- authenticated every privilege on a new public table, and the runtime enables no row
-- level security, so PostgREST served all of it to anyone holding the anon key: read,
-- write and truncate. The revoke in the first migration only reached tables that
-- already existed.
--
-- Only the server reads these, as postgres (their owner) or service_role. So: no
-- privileges for anon or authenticated on any table created from now on, none on the
-- runtime's tables that exist already, and row level security on those as a second
-- wall (the owner and service_role are not subject to it).

alter default privileges for role postgres in schema public
  revoke all on tables from anon, authenticated;
alter default privileges for role postgres in schema public
  revoke all on sequences from anon, authenticated;
alter default privileges for role postgres in schema public
  revoke all on functions from public, anon, authenticated;

revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;

do $$
declare
  t text;
begin
  for t in
    select tablename from pg_tables where schemaname = 'public' and tablename like 'aai\_%'
  loop
    execute format('alter table public.%I enable row level security', t);
  end loop;
end
$$;
