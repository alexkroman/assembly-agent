-- Calls become a back-and-forth with the person they're for (caller/tools/ask_owner.ts,
-- agent workflows/call.ts): the calling agent posts a question it can't answer itself
-- ("is 7:30 OK?"), the assistant's call run tells the user within seconds, and their
-- answer goes back through add_call_update. Plus whether "they picked up" was said.

alter table public.calls add column owner_questions jsonb not null default '[]';
alter table public.calls add column questions_told int not null default 0;
alter table public.calls add column answered_told boolean not null default false;

-- Post a question from the call in progress on this calling session; the count, or null.
create function public.add_call_question(p_session_id text, p_text text)
returns int
language sql
set search_path = public
as $$
  update public.calls
     set owner_questions = owner_questions
       || jsonb_build_array(jsonb_build_object('text', left(p_text, 300), 'at', now()))
   where call_session_id = p_session_id and status = 'in_progress'
     and jsonb_array_length(owner_questions) < 10
  returning jsonb_array_length(owner_questions);
$$;

revoke execute on function public.add_call_question from public, anon, authenticated;
grant execute on function public.add_call_question to service_role;
