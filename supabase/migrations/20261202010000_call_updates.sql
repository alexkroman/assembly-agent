-- Live updates to a call in progress (agent tools/update_call.ts, caller/agent.ts): "tell
-- them four works for me" while the call is still going. The assistant appends to the
-- user's live call; the calling agent relays each new one on the call, once.

alter table public.calls add column owner_updates jsonb not null default '[]';
alter table public.calls add column updates_said int not null default 0;

-- Append to THIS user's newest live call, atomically; the call's id, or null when none.
create function public.add_call_update(p_client_id text, p_text text)
returns text
language sql
set search_path = public
as $$
  update public.calls
     set owner_updates = owner_updates
       || jsonb_build_array(jsonb_build_object('text', left(p_text, 300), 'at', now()))
   where id = (
     select id from public.calls
      where client_id = p_client_id and status in ('dialing', 'in_progress')
        and jsonb_array_length(owner_updates) < 20
      order by created_at desc
      limit 1
   )
  returning id;
$$;

revoke execute on function public.add_call_update from public, anon, authenticated;
grant execute on function public.add_call_update to service_role;
