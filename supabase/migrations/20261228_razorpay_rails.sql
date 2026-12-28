-- ============================================================
-- Razorpay test / Razorpay live / Play days kept apart
-- (hardening T-180, T-185, T-186, S16, and the Critical below).
--
-- WHY
-- 1. Critical: test or live was read from the payment's notes, which
--    the payer's browser can set. A free test payment could be stored
--    as live and stay paid Pro after launch. The order row we write
--    ourselves now holds the environment, and the function below
--    reads it from there, whatever the caller passes.
-- 2. All purchases shared one row with one expiry. A late test
--    webhook hid paid days, a Play event erased Razorpay days, and a
--    refund took days from another purchase. Each payment now keeps
--    its own unused days; the shared row is the summary.
--
-- pro_entitlements keeps its shape and meaning, and all function
-- signatures are unchanged, so every reader keeps working.
--
-- DATA: written for a database that has only ever used Razorpay TEST
-- keys. The first run marks every existing order, payment and
-- Razorpay grant as test. DO NOT apply for the first time after a
-- live payment exists. Later runs change no rows.
--
-- APPLY ORDER: after 20261223_razorpay_env_isolation.sql, BEFORE
-- deploying the backend that writes razorpay_orders.environment
-- (without the column that backend refuses to start a checkout).
-- Never re-run 20261222/20261223 afterwards: they would restore the
-- old functions.
--
-- ROLLBACK (deploy the previous backend first): re-run
-- 20261222_pro_entitlement_hardening.sql,
-- 20261222_razorpay_payments.sql, then
-- 20261223_razorpay_env_isolation.sql. The added columns and table
-- can stay; the summary rows remain valid. After a rollback, do not
-- return to this version without recomputing remaining_ms.
-- ============================================================
begin;

create table if not exists public.pro_rail_state (
  user_id text primary key,
  -- Play / RevenueCat access, kept apart from Razorpay days.
  rc_expires_at_ms bigint,
  rc_environment text,
  rc_event_at_ms bigint not null default 0,
  rc_event_id text,
  -- Up to when used days were taken off razorpay_payments.remaining_ms.
  settled_at_ms bigint not null default 0,
  updated_at timestamptz not null default now()
);
alter table public.pro_rail_state enable row level security;
-- Intentionally no policies: fail closed for client roles.
revoke all on table public.pro_rail_state from public, anon, authenticated;

alter table public.razorpay_payments
  add column if not exists environment text,
  add column if not exists duration_ms bigint,
  add column if not exists remaining_ms bigint not null default 0,
  add column if not exists granted_at_ms bigint;

do $$
declare
  v_now bigint := (extract(epoch from clock_timestamp()) * 1000)::bigint;
  v_ent record;
  v_pay record;
  v_left bigint;
  v_take bigint;
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'razorpay_orders'
      and column_name = 'environment'
  ) then
    return; -- already converted
  end if;
  alter table public.razorpay_orders
    add column environment text check (environment in ('test', 'live'));

  update public.razorpay_orders set environment = 'test';
  update public.razorpay_payments set
    environment = 'test',
    granted_at_ms = (extract(epoch from created_at) * 1000)::bigint,
    duration_ms = 86400000::bigint * case plan
      when 'trip_3d' then 3 when 'trip_1w' then 7
      when 'monthly' then 30 when 'yearly' then 365 else 0 end;
  update public.pro_entitlements set environment = 'test'
    where last_event_type like 'RAZORPAY%';

  -- Split each running expiry over the user's newest payments.
  for v_ent in
    select * from public.pro_entitlements where is_pro and expires_at_ms > v_now
  loop
    if v_ent.last_event_type like 'RAZORPAY%' then
      insert into public.pro_rail_state (user_id, settled_at_ms)
        values (v_ent.user_id, v_now);
      v_left := v_ent.expires_at_ms - v_now;
      for v_pay in
        select payment_id, duration_ms from public.razorpay_payments
        where user_id = v_ent.user_id and status = 'captured'
        order by granted_at_ms desc, payment_id desc
      loop
        v_take := least(v_left, v_pay.duration_ms);
        exit when v_take <= 0;
        update public.razorpay_payments set remaining_ms = v_take
          where payment_id = v_pay.payment_id;
        v_left := v_left - v_take;
      end loop;
    else
      insert into public.pro_rail_state (
        user_id, rc_expires_at_ms, rc_environment, rc_event_at_ms, rc_event_id, settled_at_ms
      ) values (
        v_ent.user_id, v_ent.expires_at_ms, v_ent.environment,
        v_ent.last_event_at_ms, v_ent.last_event_id, v_now
      );
    end if;
  end loop;
  -- Ended Play rows keep their event guard against replays.
  insert into public.pro_rail_state (user_id, rc_event_at_ms, rc_event_id, settled_at_ms)
    select user_id, last_event_at_ms, last_event_id, v_now
    from public.pro_entitlements
    where coalesce(last_event_type, '') <> '' and last_event_type not like 'RAZORPAY%'
    on conflict (user_id) do nothing;
end;
$$;

create index if not exists razorpay_payments_remaining_idx
  on public.razorpay_payments (user_id) where remaining_ms > 0;

-- Lock this user's money state and take off the days used since the
-- last change, oldest purchase first. Live days do not run while Play
-- access covers the user. Returns the time to calculate from (never
-- goes back when two servers' clocks differ).
create or replace function public.pro_settle(p_user_id text, p_now_ms bigint)
returns bigint
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_state record;
  v_now bigint;
  v_env text;
  v_used bigint;
  v_pay record;
  v_take bigint;
begin
  insert into public.pro_rail_state (user_id, settled_at_ms)
    values (p_user_id, p_now_ms) on conflict (user_id) do nothing;
  select * into v_state from public.pro_rail_state
    where user_id = p_user_id for update;
  v_now := greatest(p_now_ms, v_state.settled_at_ms);
  foreach v_env in array array['live', 'test'] loop
    v_used := v_now - case when v_env = 'live'
      then greatest(v_state.settled_at_ms, least(v_now, coalesce(v_state.rc_expires_at_ms, 0)))
      else v_state.settled_at_ms end;
    for v_pay in
      select payment_id, remaining_ms from public.razorpay_payments
      where user_id = p_user_id and environment = v_env and remaining_ms > 0
      order by granted_at_ms, payment_id
    loop
      exit when v_used <= 0;
      v_take := least(v_used, v_pay.remaining_ms);
      update public.razorpay_payments set remaining_ms = remaining_ms - v_take
        where payment_id = v_pay.payment_id;
      v_used := v_used - v_take;
    end loop;
  end loop;
  update public.pro_rail_state set settled_at_ms = v_now, updated_at = now()
    where user_id = p_user_id;
  return v_now;
end;
$$;

-- Write the summary row. Paid access (live or Play) always wins over
-- test days. Returns the expiry of the live or test side asked for.
create or replace function public.pro_summarise(
  p_user_id text, p_now_ms bigint, p_event_type text, p_event_at_ms bigint,
  p_event_id text, p_product_id text, p_period_type text, p_side text
) returns bigint
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_rc bigint;
  v_rc_env text;
  v_live bigint;
  v_test bigint;
  v_expiry bigint;
  v_env text;
begin
  select rc_expires_at_ms, rc_environment into v_rc, v_rc_env
    from public.pro_rail_state where user_id = p_user_id;
  select coalesce(sum(remaining_ms) filter (where environment = 'live'), 0),
         coalesce(sum(remaining_ms) filter (where environment = 'test'), 0)
    into v_live, v_test
    from public.razorpay_payments where user_id = p_user_id and remaining_ms > 0;
  if v_live > 0 then
    v_env := 'live';
  elsif coalesce(v_rc, 0) > p_now_ms then
    v_env := v_rc_env;
  elsif v_test > 0 then
    v_env := 'test';
  end if;
  if v_live > 0 or coalesce(v_rc, 0) > p_now_ms then
    v_expiry := greatest(p_now_ms, coalesce(v_rc, 0)) + v_live;
  elsif v_test > 0 then
    v_expiry := p_now_ms + v_test;
  end if;

  insert into public.pro_entitlements as e (
    user_id, is_pro, expires_at_ms, product_id, period_type, last_event_type,
    environment, last_event_at_ms, last_event_id, updated_at
  ) values (
    p_user_id, v_expiry is not null, v_expiry, p_product_id, p_period_type, p_event_type,
    v_env, p_event_at_ms, p_event_id, now()
  )
  on conflict (user_id) do update set
    is_pro = excluded.is_pro,
    expires_at_ms = excluded.expires_at_ms,
    product_id = coalesce(excluded.product_id, e.product_id),
    period_type = coalesce(excluded.period_type, e.period_type),
    last_event_type = excluded.last_event_type,
    environment = excluded.environment,
    last_event_at_ms = greatest(e.last_event_at_ms, excluded.last_event_at_ms),
    last_event_id = excluded.last_event_id,
    updated_at = now();
  return case when p_side = 'test' then p_now_ms + v_test else v_expiry end;
end;
$$;

-- Play / RevenueCat event: changes Play access only. Its replay guard
-- no longer mixes with Razorpay event times.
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
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_now bigint;
  v_state record;
begin
  v_now := public.pro_settle(p_user_id, (extract(epoch from clock_timestamp()) * 1000)::bigint);
  select * into v_state from public.pro_rail_state where user_id = p_user_id;
  if p_event_at_ms < v_state.rc_event_at_ms
     or (p_event_at_ms = v_state.rc_event_at_ms
         and p_event_id is not distinct from v_state.rc_event_id) then
    return;
  end if;
  update public.pro_rail_state set
    rc_expires_at_ms = case when p_is_pro then p_expires_at_ms end,
    rc_environment = p_environment,
    rc_event_at_ms = p_event_at_ms,
    rc_event_id = p_event_id
  where user_id = p_user_id;
  perform public.pro_summarise(p_user_id, v_now, p_last_event_type, p_event_at_ms,
    p_event_id, p_product_id, p_period_type, 'live');
end;
$$;

-- Captured payment. Returns 'granted', 'duplicate' or 'refunded', as
-- before. p_environment is ignored: only our order row decides, and
-- an order without a value counts as test.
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
set search_path = public, pg_temp
as $$
declare
  v_status text;
  v_env text;
  v_now bigint;
  v_refunded bigint;
  v_days bigint;
  v_expiry bigint;
begin
  -- One delivery of a payment at a time, then one change per user.
  perform pg_advisory_xact_lock(hashtextextended(p_payment_id, 0));
  v_now := public.pro_settle(p_user_id, p_now_ms);
  select status into v_status from public.razorpay_payments
    where payment_id = p_payment_id for update;
  if v_status in ('captured', 'refunded') then
    return 'duplicate';
  end if;
  select case when environment = 'live' then 'live' else 'test' end into v_env
    from public.razorpay_orders where order_id = p_order_id;
  v_env := coalesce(v_env, 'test');

  -- Refunds that arrived first count by their size.
  select coalesce(sum(amount_paise), 0) into v_refunded
    from public.razorpay_refunds where payment_id = p_payment_id;
  v_days := p_duration_ms - round(
    p_duration_ms * least(1.0, v_refunded::numeric / greatest(p_amount_paise, 1)))::bigint;
  v_status := case when v_refunded >= p_amount_paise then 'refunded' else 'captured' end;

  insert into public.razorpay_payments (
    payment_id, order_id, user_id, plan, amount_paise, status,
    environment, duration_ms, remaining_ms, granted_at_ms, event_at_ms, updated_at
  ) values (
    p_payment_id, p_order_id, p_user_id, p_plan, p_amount_paise, v_status,
    v_env, p_duration_ms, v_days, v_now, p_event_at_ms, now()
  )
  on conflict (payment_id) do update set
    status = excluded.status,
    environment = excluded.environment,
    duration_ms = excluded.duration_ms,
    remaining_ms = excluded.remaining_ms,
    granted_at_ms = excluded.granted_at_ms,
    event_at_ms = excluded.event_at_ms,
    updated_at = now();

  update public.razorpay_orders
    set status = case when v_status = 'refunded' then 'refunded' else 'paid' end,
        updated_at = now()
    where order_id = p_order_id;
  if v_status = 'refunded' then
    return 'refunded';
  end if;
  v_expiry := public.pro_summarise(p_user_id, v_now, 'RAZORPAY_CAPTURED', p_event_at_ms,
    p_payment_id, p_plan, 'razorpay', v_env);
  update public.razorpay_payments set granted_expires_at_ms = v_expiry
    where payment_id = p_payment_id;
  return 'granted';
end;
$$;

-- Processed refund. Returns 'revoked', 'duplicate' or
-- 'unknown_payment', as before. Takes back only unused days of the
-- refunded payment, worked out here from all its refunds
-- (p_shorten_ms is ignored: the caller may not know the payment yet).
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
set search_path = public, pg_temp
as $$
declare
  v_inserted boolean;
  v_user_id text;
  v_pay record;
  v_now bigint;
  v_total bigint;
  v_take bigint;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_payment_id, 0));
  insert into public.razorpay_refunds (refund_id, payment_id, amount_paise, event_at_ms)
    values (p_refund_id, p_payment_id, p_amount_paise, p_event_at_ms)
    on conflict (refund_id) do nothing
    returning true into v_inserted;
  if v_inserted is null then
    return 'duplicate';
  end if;

  select user_id into v_user_id from public.razorpay_payments
    where payment_id = p_payment_id and status = 'captured';
  if v_user_id is null then
    return 'unknown_payment';
  end if;
  v_now := public.pro_settle(v_user_id, p_now_ms);
  select * into v_pay from public.razorpay_payments
    where payment_id = p_payment_id for update;
  select coalesce(sum(amount_paise), 0) into v_total
    from public.razorpay_refunds where payment_id = p_payment_id;
  if v_total >= v_pay.amount_paise then
    v_take := v_pay.remaining_ms;
  else
    v_take := least(v_pay.remaining_ms, round(
      coalesce(v_pay.duration_ms, 0) * (p_amount_paise::numeric / v_pay.amount_paise))::bigint);
  end if;
  update public.razorpay_refunds set shortened_ms = v_take where refund_id = p_refund_id;
  update public.razorpay_payments set
    remaining_ms = remaining_ms - v_take,
    status = case when v_total >= v_pay.amount_paise then 'refunded' else status end,
    updated_at = now()
  where payment_id = p_payment_id;
  if v_total >= v_pay.amount_paise then
    update public.razorpay_orders set status = 'refunded', updated_at = now()
      where order_id = v_pay.order_id;
  end if;
  perform public.pro_summarise(v_user_id, v_now, 'RAZORPAY_REFUND', p_event_at_ms,
    p_refund_id, null, null, v_pay.environment);
  return 'revoked';
end;
$$;

-- Only the backend (service role) may call any of these.
revoke all on function public.pro_settle(text, bigint) from public, anon, authenticated;
revoke all on function public.pro_summarise(text, bigint, text, bigint, text, text, text, text)
  from public, anon, authenticated;
revoke all on function public.apply_pro_entitlement(
  text, boolean, bigint, text, text, text, text, bigint, text
) from public, anon, authenticated;
revoke all on function public.apply_razorpay_payment(
  text, text, text, text, integer, bigint, bigint, bigint, text
) from public, anon, authenticated;
revoke all on function public.apply_razorpay_refund(
  text, text, integer, bigint, bigint, bigint
) from public, anon, authenticated;

commit;
