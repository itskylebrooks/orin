-- Uploads and code execution.
--
-- Uploaded files live in Anthropic's Files API, not in this database. This
-- table only remembers their IDs so they can be deleted with the conversation.

alter table public.conversations add column container_id text;  -- code execution container, reused between turns

create table public.files (
  file_id         text primary key,
  conversation_id uuid not null references public.conversations (id) on delete cascade,
  created_at      timestamptz not null default now()
);
create index files_conversation on public.files (conversation_id);

alter table public.files enable row level security;
revoke all on public.files from anon, authenticated;

create function public.set_container(p_conversation_id uuid, p_container_id text) returns void
language sql set search_path = '' as $$
  update public.conversations set container_id = p_container_id where id = p_conversation_id;
$$;

create function public.add_files(p_conversation_id uuid, p_file_ids jsonb) returns void
language sql set search_path = '' as $$
  insert into public.files (file_id, conversation_id)
  select t.file_id, p_conversation_id from jsonb_array_elements_text(p_file_ids) as t (file_id)
  where exists (select 1 from public.conversations c where c.id = p_conversation_id)
  on conflict do nothing;
$$;

-- Deleting conversations now reports the files that belonged to them, so the
-- bot can delete those from the Files API too.
drop function public.delete_conversation(bigint, bigint);
create function public.delete_conversation(p_chat_id bigint, p_thread_id bigint) returns jsonb
language plpgsql set search_path = '' as $$
declare
  file_ids jsonb;
begin
  select coalesce(jsonb_agg(f.file_id), '[]'::jsonb) into file_ids
  from public.files f join public.conversations c on c.id = f.conversation_id
  where c.chat_id = p_chat_id and c.thread_id = p_thread_id;
  delete from public.conversations where chat_id = p_chat_id and thread_id = p_thread_id;
  return file_ids;
end $$;

drop function public.delete_conversations_of_user(bigint);
create function public.delete_conversations_of_user(p_user_id bigint) returns jsonb
language plpgsql set search_path = '' as $$
declare
  file_ids jsonb;
  deleted integer;
begin
  select coalesce(jsonb_agg(f.file_id), '[]'::jsonb) into file_ids
  from public.files f join public.conversations c on c.id = f.conversation_id
  where c.user_id = p_user_id;
  delete from public.conversations where user_id = p_user_id;
  get diagnostics deleted = row_count;
  return jsonb_build_object('count', deleted, 'file_ids', file_ids);
end $$;

-- Album claims and other notices are only needed briefly.
create or replace function public.prune(p_update_ttl_seconds integer) returns void
language sql set search_path = '' as $$
  delete from public.processed_updates where created_at < now() - make_interval(secs => p_update_ttl_seconds);
  delete from public.locks where expires_at < now();
  delete from public.notices where sent_at < now() - interval '7 days';
$$;

revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on all functions in schema public to service_role;
