-- Razorpay Pro (web checkout, test mode first).
--
-- Three audit/binding tables, written only by the backend (service
-- role): clients never read or write them (RLS enabled, no policies,
-- fail closed). No card/UPI data ever touches us — only Razorpay
-- ids, plan, amounts and status, exportable for GST/records.
--
-- razorpay_orders is the binding authority: the webhook grants only
-- for an order row we created for an authenticated user, at the
-- exact plan price recorded here. razorpay_payments makes grants
-- idempotent on payment id; razorpay_refunds makes revokes
-- idempotent on refund id (partial refunds included).

create table if not exists public.razorpay_orders (
  order_id text primary key,
  user_id text not null,
  plan text not null,
  amount_paise integer not null,
  currency text not null default 'INR',
  status text not null default 'created',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists razorpay_orders_user_idx
  on public.razorpay_orders (user_id, created_at desc);

create table if not exists public.razorpay_payments (
  payment_id text primary key,
  order_id text not null,
  user_id text not null,
  plan text not null,
  amount_paise integer not null,
  status text not null, -- captured | failed | refunded
  granted_expires_at_ms bigint,
  event_at_ms bigint not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists razorpay_payments_order_idx
  on public.razorpay_payments (order_id);
create index if not exists razorpay_payments_user_idx
  on public.razorpay_payments (user_id, created_at desc);

create table if not exists public.razorpay_refunds (
  refund_id text primary key,
  payment_id text not null,
  amount_paise integer not null,
  shortened_ms bigint not null default 0,
  event_at_ms bigint not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists razorpay_refunds_payment_idx
  on public.razorpay_refunds (payment_id);

alter table public.razorpay_orders enable row level security;
alter table public.razorpay_payments enable row level security;
alter table public.razorpay_refunds enable row level security;
-- Intentionally no policies: fail closed for client roles.

-- Atomic captured-payment apply. Returns:
--   'granted'   first sight of this payment id: Pro extended by
--               stacking from max(now, current expiry), never shortened
--   'duplicate' payment id already captured/refunded: replay, no-op
--   'refunded'  a refund for this payment arrived first: record, no grant
-- A previous 'failed' row for the same id upgrades to captured.
create or replace function public.apply_razorpay_payment(
  p_payment_id text,
  p_order_id text,
  p_user_id text,
  p_plan text,
  p_amount_paise integer,
  p_duration_ms bigint,
  p_now_ms bigint,
  p_event_at_ms bigint,
  p_environment text
) returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_existing_status text;
  v_current_expiry bigint;
  v_new_expiry bigint;
begin
  -- Serialize concurrent deliveries of the same payment (Razorpay
  -- retries + order.paid/payment.captured double-fire): without
  -- this, two first-sight webhooks could both stack days.
  perform pg_advisory_xact_lock(hashtextextended(p_payment_id, 0));
  select status into v_existing_status
    from public.razorpay_payments where payment_id = p_payment_id
    for update;
  if v_existing_status in ('captured', 'refunded') then
    return 'duplicate';
  end if;

  if exists (select 1 from public.razorpay_refunds where payment_id = p_payment_id) then
    insert into public.razorpay_payments (
      payment_id, order_id, user_id, plan, amount_paise, status, event_at_ms, updated_at
    ) values (
      p_payment_id, p_order_id, p_user_id, p_plan, p_amount_paise, 'refunded', p_event_at_ms, now()
    )
    on conflict (payment_id) do update set
      status = 'refunded', event_at_ms = excluded.event_at_ms, updated_at = now();
    update public.razorpay_orders set status = 'refunded', updated_at = now()
      where order_id = p_order_id;
    return 'refunded';
  end if;

  -- Lock the entitlement row so concurrent grants stack, not race.
  insert into public.pro_entitlements (user_id, is_pro, last_event_at_ms)
    values (p_user_id, false, 0)
    on conflict (user_id) do nothing;
  select case when is_pro then expires_at_ms end into v_current_expiry
    from public.pro_entitlements where user_id = p_user_id
    for update;
  v_new_expiry := greatest(p_now_ms, coalesce(v_current_expiry, 0)) + p_duration_ms;

  insert into public.razorpay_payments (
    payment_id, order_id, user_id, plan, amount_paise, status,
    granted_expires_at_ms, event_at_ms, updated_at
  ) values (
    p_payment_id, p_order_id, p_user_id, p_plan, p_amount_paise, 'captured',
    v_new_expiry, p_event_at_ms, now()
  )
  on conflict (payment_id) do update set
    status = 'captured',
    granted_expires_at_ms = excluded.granted_expires_at_ms,
    event_at_ms = excluded.event_at_ms,
    updated_at = now()
  where razorpay_payments.status = 'failed';

  update public.pro_entitlements set
    is_pro = true,
    expires_at_ms = v_new_expiry,
    product_id = p_plan,
    period_type = 'razorpay',
    last_event_type = 'RAZORPAY_CAPTURED',
    environment = p_environment,
    last_event_at_ms = greatest(last_event_at_ms, p_event_at_ms),
    last_event_id = p_payment_id,
    updated_at = now()
  where user_id = p_user_id;

  update public.razorpay_orders set status = 'paid', updated_at = now()
    where order_id = p_order_id;
  return 'granted';
end;
$$;

-- Atomic refund apply. Returns:
--   'revoked'   first sight of this refund id: expiry shortened by
--               p_shorten_ms (full refund = the granted days),
--               floored at now; Pro ends if nothing is left
--   'duplicate' refund id already applied: replay, no-op
--   'unknown_payment' refund recorded, payment not seen yet; a later
--               captured event for it will not grant (see above)
create or replace function public.apply_razorpay_refund(
  p_refund_id text,
  p_payment_id text,
  p_amount_paise integer,
  p_shorten_ms bigint,
  p_now_ms bigint,
  p_event_at_ms bigint
) returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_inserted boolean;
  v_user_id text;
  v_order_id text;
  v_paid_amount integer;
  v_refunded_total integer;
  v_expiry bigint;
  v_new_expiry bigint;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_payment_id, 0));
  insert into public.razorpay_refunds (
    refund_id, payment_id, amount_paise, shortened_ms, event_at_ms
  ) values (
    p_refund_id, p_payment_id, p_amount_paise, p_shorten_ms, p_event_at_ms
  )
  on conflict (refund_id) do nothing
  returning true into v_inserted;
  if v_inserted is null then
    return 'duplicate';
  end if;

  select user_id, order_id, amount_paise into v_user_id, v_order_id, v_paid_amount
    from public.razorpay_payments
    where payment_id = p_payment_id and status = 'captured'
    for update;
  if v_user_id is null then
    return 'unknown_payment';
  end if;

  select expires_at_ms into v_expiry
    from public.pro_entitlements where user_id = v_user_id
    for update;
  if v_expiry is not null then
    v_new_expiry := v_expiry - p_shorten_ms;
    update public.pro_entitlements set
      is_pro = v_new_expiry > p_now_ms,
      expires_at_ms = case when v_new_expiry > p_now_ms then v_new_expiry end,
      last_event_type = 'RAZORPAY_REFUND',
      last_event_at_ms = greatest(last_event_at_ms, p_event_at_ms),
      last_event_id = p_refund_id,
      updated_at = now()
    where user_id = v_user_id;
  end if;

  -- Payment/order flip to refunded only once refunds cover the full
  -- paid amount; partial refunds keep status captured.
  select coalesce(sum(amount_paise), 0) into v_refunded_total
    from public.razorpay_refunds where payment_id = p_payment_id;
  if v_refunded_total >= v_paid_amount then
    update public.razorpay_payments set status = 'refunded', updated_at = now()
      where payment_id = p_payment_id;
    update public.razorpay_orders set status = 'refunded', updated_at = now()
      where order_id = v_order_id;
  end if;
  return 'revoked';
end;
$$;

-- Only the service role (backend) may call these.
revoke all on function public.apply_razorpay_payment(
  text, text, text, text, integer, bigint, bigint, bigint, text
) from public, anon, authenticated;
revoke all on function public.apply_razorpay_refund(
  text, text, integer, bigint, bigint, bigint
) from public, anon, authenticated;
