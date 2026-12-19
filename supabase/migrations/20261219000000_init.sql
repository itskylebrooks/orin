-- Orin schema. Run once in the Supabase SQL editor, or with `supabase db push`.
--
-- Access model: every table has row level security enabled and no policies,
-- and the anon and authenticated roles hold no privileges, so the public API
-- keys can read and write nothing. The bot connects with the service role
-- key and does all its work through the functions at the end of this file.

create table public.users (
  telegram_id bigint primary key,
  name        text not null,
  username    text,
  status      text not null default 'pending' check (status in ('pending', 'allowed', 'removed')),
  lang        text not null default 'en',
  cap_usd     numeric(10, 2),              -- null: the default cap applies
  created_at  timestamptz not null default now()
);

-- One conversation per chat and topic thread. /new and /forget delete it.
create table public.conversations (
  id         uuid primary key default gen_random_uuid(),
  chat_id    bigint not null,
  thread_id  bigint not null default 0,    -- 0: the chat has no topic threads
  user_id    bigint not null,              -- who started it; /forgetall deletes by this
  model      text not null,
  created_at timestamptz not null default now(),
  unique (chat_id, thread_id)
);
create index conversations_user on public.conversations (user_id);

create table public.messages (
  id              bigint generated always as identity primary key,
  conversation_id uuid not null references public.conversations (id) on delete cascade,
  role            text not null check (role in ('user', 'assistant', 'system')),
  content         jsonb not null,          -- Anthropic content blocks, replayed unchanged
  created_at      timestamptz not null default now()
);
create index messages_conversation on public.messages (conversation_id, id);

-- One row per model call. Holds token counts and cost, never message content.
create table public.usage (
  id                 bigint generated always as identity primary key,
  user_id            bigint not null,
  month              text not null,        -- 'YYYY-MM' in the configured time zone
  model              text not null,
  input_tokens       bigint not null default 0,
  output_tokens      bigint not null default 0,
  cache_write_tokens bigint not null default 0,
  cache_read_tokens  bigint not null default 0,
  web_searches       integer not null default 0,
  cost_usd           numeric(12, 6) not null,
  created_at         timestamptz not null default now()
);
create index usage_month_user on public.usage (month, user_id);

create table public.processed_updates (
  update_id  bigint primary key,
  created_at timestamptz not null default now()
);

-- One row per conversation that is being answered right now.
create table public.locks (
  key            text primary key,
  expires_at     timestamptz not null,
  stop_requested boolean not null default false
);

-- When a notice was last sent, so the owner is not told the same thing per message.
create table public.notices (
  key     text primary key,
  sent_at timestamptz not null default now()
);

alter table public.users             enable row level security;
alter table public.conversations     enable row level security;
alter table public.messages          enable row level security;
alter table public.usage             enable row level security;
alter table public.processed_updates enable row level security;
alter table public.locks             enable row level security;
alter table public.notices           enable row level security;

revoke all on public.users, public.conversations, public.messages, public.usage,
  public.processed_updates, public.locks, public.notices from anon, authenticated;

-- Functions ---------------------------------------------------------------------
-- Each returns jsonb (or nothing), so the bot gets the same shape from every call.

create function public.get_user(p_telegram_id bigint) returns jsonb
language sql stable set search_path = '' as $$
  select to_jsonb(u) from public.users u where u.telegram_id = p_telegram_id;
$$;

create function public.upsert_user(p_telegram_id bigint, p_name text, p_username text, p_status text, p_lang text, p_cap_usd numeric)
returns void language sql set search_path = '' as $$
  insert into public.users (telegram_id, name, username, status, lang, cap_usd)
  values (p_telegram_id, p_name, p_username, p_status, p_lang, p_cap_usd)
  on conflict (telegram_id) do update
    set name = excluded.name, username = excluded.username, status = excluded.status,
        lang = excluded.lang, cap_usd = excluded.cap_usd;
$$;

create function public.list_users() returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(to_jsonb(u) order by u.created_at, u.telegram_id), '[]'::jsonb) from public.users u;
$$;

-- True the first time an update ID is seen, false for Telegram's retries.
create function public.claim_update(p_update_id bigint) returns jsonb
language plpgsql set search_path = '' as $$
begin
  insert into public.processed_updates (update_id) values (p_update_id) on conflict do nothing;
  return to_jsonb(found);
end $$;

create function public.get_or_create_conversation(p_chat_id bigint, p_thread_id bigint, p_user_id bigint, p_model text)
returns jsonb language plpgsql set search_path = '' as $$
declare
  result jsonb;
begin
  insert into public.conversations (chat_id, thread_id, user_id, model)
  values (p_chat_id, p_thread_id, p_user_id, p_model)
  on conflict (chat_id, thread_id) do nothing;
  select to_jsonb(c) into result from public.conversations c where c.chat_id = p_chat_id and c.thread_id = p_thread_id;
  return result;
end $$;

create function public.set_model(p_conversation_id uuid, p_model text) returns void
language sql set search_path = '' as $$
  update public.conversations set model = p_model where id = p_conversation_id;
$$;

create function public.get_messages(p_conversation_id uuid) returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('role', m.role, 'content', m.content) order by m.id), '[]'::jsonb)
  from public.messages m where m.conversation_id = p_conversation_id;
$$;

-- p_messages is an array of {role, content}. Does nothing if the conversation was deleted meanwhile.
create function public.append_messages(p_conversation_id uuid, p_messages jsonb) returns void
language sql set search_path = '' as $$
  insert into public.messages (conversation_id, role, content)
  select p_conversation_id, t.item ->> 'role', t.item -> 'content'
  from jsonb_array_elements(p_messages) with ordinality as t (item, position)
  where exists (select 1 from public.conversations c where c.id = p_conversation_id)
  order by t.position;
$$;

-- Swaps a conversation's history for a shorter one (after compaction) in one transaction.
create function public.replace_messages(p_conversation_id uuid, p_messages jsonb) returns void
language plpgsql set search_path = '' as $$
begin
  delete from public.messages where conversation_id = p_conversation_id;
  perform public.append_messages(p_conversation_id, p_messages);
end $$;

create function public.delete_conversation(p_chat_id bigint, p_thread_id bigint) returns void
language sql set search_path = '' as $$
  delete from public.conversations where chat_id = p_chat_id and thread_id = p_thread_id;
$$;

create function public.delete_conversations_of_user(p_user_id bigint) returns jsonb
language plpgsql set search_path = '' as $$
declare
  deleted integer;
begin
  delete from public.conversations where user_id = p_user_id;
  get diagnostics deleted = row_count;
  return to_jsonb(deleted);
end $$;

create function public.record_usage(p_user_id bigint, p_month text, p_model text, p_input_tokens bigint, p_output_tokens bigint,
  p_cache_write_tokens bigint, p_cache_read_tokens bigint, p_web_searches integer, p_cost_usd numeric)
returns void language sql set search_path = '' as $$
  insert into public.usage (user_id, month, model, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, web_searches, cost_usd)
  values (p_user_id, p_month, p_model, p_input_tokens, p_output_tokens, p_cache_write_tokens, p_cache_read_tokens, p_web_searches, p_cost_usd);
$$;

create function public.month_spend(p_user_id bigint, p_month text) returns jsonb
language sql stable set search_path = '' as $$
  select to_jsonb(coalesce(sum(cost_usd), 0)) from public.usage where user_id = p_user_id and month = p_month;
$$;

create function public.usage_by_user(p_month text) returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('user_id', t.user_id, 'cost_usd', t.cost) order by t.cost desc), '[]'::jsonb)
  from (select user_id, sum(cost_usd) as cost from public.usage where month = p_month group by user_id) t;
$$;

create function public.usage_by_model(p_month text) returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('model', t.model, 'cost_usd', t.cost) order by t.cost desc), '[]'::jsonb)
  from (select model, sum(cost_usd) as cost from public.usage where month = p_month group by model) t;
$$;

-- Takes the lock if it is free or has expired. A crashed job frees its lock by expiry.
create function public.acquire_lock(p_key text, p_ttl_seconds integer) returns jsonb
language plpgsql set search_path = '' as $$
begin
  insert into public.locks (key, expires_at) values (p_key, now() + make_interval(secs => p_ttl_seconds))
  on conflict (key) do update set expires_at = excluded.expires_at, stop_requested = false
    where public.locks.expires_at < now();
  return to_jsonb(found);
end $$;

create function public.release_lock(p_key text) returns void
language sql set search_path = '' as $$
  delete from public.locks where key = p_key;
$$;

-- The user pressed Stop. True if an answer is in progress for this key.
create function public.request_stop(p_key text) returns jsonb
language plpgsql set search_path = '' as $$
begin
  update public.locks set stop_requested = true where key = p_key and expires_at >= now();
  return to_jsonb(found);
end $$;

create function public.stop_requested(p_key text) returns jsonb
language sql stable set search_path = '' as $$
  select to_jsonb(coalesce((select stop_requested from public.locks where key = p_key), false));
$$;

-- True if no notice with this key was sent within the interval; records the new one.
create function public.claim_notice(p_key text, p_min_interval_seconds integer) returns jsonb
language plpgsql set search_path = '' as $$
begin
  insert into public.notices (key) values (p_key)
  on conflict (key) do update set sent_at = now()
    where public.notices.sent_at < now() - make_interval(secs => p_min_interval_seconds);
  return to_jsonb(found);
end $$;

-- Housekeeping, called by the daily schedule.
create function public.prune(p_update_ttl_seconds integer) returns void
language sql set search_path = '' as $$
  delete from public.processed_updates where created_at < now() - make_interval(secs => p_update_ttl_seconds);
  delete from public.locks where expires_at < now();
$$;

-- Only the service role may call the functions.
revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on all functions in schema public to service_role;
