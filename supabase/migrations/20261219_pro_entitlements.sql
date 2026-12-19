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
  updated_at timestamptz not null default now()
);

alter table public.pro_entitlements enable row level security;
-- Intentionally no policies: fail closed for client roles.
