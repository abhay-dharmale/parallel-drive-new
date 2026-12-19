-- PR #43: server-side Pro entitlement state, written only by the
-- backend RevenueCat webhook (service role). Clients never read or
-- write this table directly: RLS is enabled with no policies, so
-- anon/authenticated roles get nothing; the service role bypasses
-- RLS. user_id is the Supabase auth user id (RevenueCat appUserID).
create table if not exists public.pro_entitlements (
  user_id text primary key,
  is_pro boolean not null default false,
  expires_at_ms bigint,
  product_id text,
  period_type text,
  last_event_type text,
  environment text,
  last_event_at_ms bigint not null default 0,
  last_event_id text,
  updated_at timestamptz not null default now()
);

alter table public.pro_entitlements enable row level security;
-- Intentionally no policies: fail closed for client roles.

-- Monotonic apply: replayed or out-of-order webhook events (a
-- purchase replayed after a refund, a delayed expiration after a
-- renewal) must not overwrite newer state. Only events at least as
-- new as the last applied one write.
create or replace function public.apply_pro_entitlement(
  p_user_id text,
  p_is_pro boolean,
  p_expires_at_ms bigint,
  p_product_id text,
  p_period_type text,
  p_last_event_type text,
  p_environment text,
  p_event_at_ms bigint,
  p_event_id text
) returns void
language sql
security definer
set search_path = public
as $$
  insert into public.pro_entitlements (
    user_id, is_pro, expires_at_ms, product_id, period_type,
    last_event_type, environment, last_event_at_ms, last_event_id,
    updated_at
  ) values (
    p_user_id, p_is_pro, p_expires_at_ms, p_product_id, p_period_type,
    p_last_event_type, p_environment, p_event_at_ms, p_event_id, now()
  )
  on conflict (user_id) do update set
    is_pro = excluded.is_pro,
    expires_at_ms = excluded.expires_at_ms,
    product_id = excluded.product_id,
    period_type = excluded.period_type,
    last_event_type = excluded.last_event_type,
    environment = excluded.environment,
    last_event_at_ms = excluded.last_event_at_ms,
    last_event_id = excluded.last_event_id,
    updated_at = now()
  where excluded.last_event_at_ms >= pro_entitlements.last_event_at_ms;
$$;

-- Only the service role (backend webhook) may call it.
revoke all on function public.apply_pro_entitlement(
  text, boolean, bigint, text, text, text, text, bigint, text
) from public, anon, authenticated;
