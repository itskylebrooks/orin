-- Memory: one short note per person, which they wrote with the bot's help and
-- saved themselves. It is given to the model in their private chat only.

create table public.memories (
  telegram_id bigint primary key,
  note        text not null check (char_length(note) between 1 and 2000),
  updated_at  timestamptz not null default now()
);

alter table public.memories enable row level security;
revoke all on public.memories from anon, authenticated;

create function public.get_memory(p_telegram_id bigint) returns text
language sql stable set search_path = '' as $$
  select note from public.memories where telegram_id = p_telegram_id;
$$;

create function public.set_memory(p_telegram_id bigint, p_note text) returns void
language sql set search_path = '' as $$
  insert into public.memories (telegram_id, note) values (p_telegram_id, p_note)
  on conflict (telegram_id) do update set note = excluded.note, updated_at = now();
$$;

create function public.delete_memory(p_telegram_id bigint) returns void
language sql set search_path = '' as $$
  delete from public.memories where telegram_id = p_telegram_id;
$$;

-- New functions are executable by everyone by default; only the bot may call these.
revoke execute on function public.get_memory(bigint), public.set_memory(bigint, text), public.delete_memory(bigint)
  from public, anon, authenticated;
grant execute on function public.get_memory(bigint), public.set_memory(bigint, text), public.delete_memory(bigint)
  to service_role;
