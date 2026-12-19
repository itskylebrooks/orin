-- "All chats" also deletes the user's topics in their private chat, so the
-- function returns those topic IDs. Group topics are shared and stay.
create or replace function public.delete_conversations_of_user(p_user_id bigint) returns jsonb
language plpgsql set search_path = '' as $$
declare
  file_ids jsonb;
  topics jsonb;
  deleted integer;
begin
  select coalesce(jsonb_agg(f.file_id), '[]'::jsonb) into file_ids
  from public.files f join public.conversations c on c.id = f.conversation_id
  where c.user_id = p_user_id;
  select coalesce(jsonb_agg(c.thread_id), '[]'::jsonb) into topics
  from public.conversations c
  where c.user_id = p_user_id and c.chat_id = p_user_id and c.thread_id <> 0;
  delete from public.conversations where user_id = p_user_id;
  get diagnostics deleted = row_count;
  return jsonb_build_object('count', deleted, 'file_ids', file_ids, 'topics', topics);
end $$;

revoke execute on function public.delete_conversations_of_user(bigint) from public, anon, authenticated;
grant execute on function public.delete_conversations_of_user(bigint) to service_role;
