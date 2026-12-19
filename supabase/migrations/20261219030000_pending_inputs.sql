-- What the bot is waiting for from a person in their private chat, such as the
-- answer to "Tell me about yourself". Their next message is taken as that
-- answer, whether or not Telegram marks it as a reply.

create table public.pending_inputs (
  telegram_id bigint primary key,
  kind        text not null,
  expires_at  timestamptz not null
);

alter table public.pending_inputs enable row level security;
revoke all on public.pending_inputs from anon, authenticated;

create function public.set_pending(p_telegram_id bigint, p_kind text, p_ttl_seconds integer) returns void
language sql set search_path = '' as $$
  delete from public.pending_inputs where expires_at < now();
  insert into public.pending_inputs (telegram_id, kind, expires_at)
  values (p_telegram_id, p_kind, now() + make_interval(secs => p_ttl_seconds))
  on conflict (telegram_id) do update set kind = excluded.kind, expires_at = excluded.expires_at;
$$;

-- Returns the kind and forgets it, or null when nothing (unexpired) is pending.
create function public.take_pending(p_telegram_id bigint) returns text
language sql set search_path = '' as $$
  delete from public.pending_inputs where telegram_id = p_telegram_id
  returning case when expires_at >= now() then kind end;
$$;

revoke execute on function public.set_pending(bigint, text, integer), public.take_pending(bigint)
  from public, anon, authenticated;
grant execute on function public.set_pending(bigint, text, integer), public.take_pending(bigint)
  to service_role;
