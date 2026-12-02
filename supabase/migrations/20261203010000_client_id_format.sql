-- The same check on every per-user table's client_id: memory_files, profile,
-- phone_verification and conversation_turns had it from the start; these four didn't.
-- client_id is what server.mjs puts on a signed-in user's requests ("u_" + their
-- Supabase id), never something a caller chooses, so a value outside this shape is a
-- bug upstream, refused here rather than stored.

alter table public.memory_sessions
  add constraint memory_sessions_client_id_format check (client_id ~ '^[A-Za-z0-9_-]{1,64}$');
alter table public.calls
  add constraint calls_client_id_format check (client_id ~ '^[A-Za-z0-9_-]{1,64}$');
alter table public.composio_sessions
  add constraint composio_sessions_client_id_format check (client_id ~ '^[A-Za-z0-9_-]{1,64}$');
alter table public.app_watches
  add constraint app_watches_client_id_format check (client_id ~ '^[A-Za-z0-9_-]{1,64}$');
