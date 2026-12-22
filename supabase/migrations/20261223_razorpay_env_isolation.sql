-- HARDEN-2 (P2): Razorpay test/live isolation for stacking.
--
-- Test-mode payments are free (Razorpay's public test UPI ids), so a
-- live purchase must not extend an expiry that came from test mode.
-- The backend reader already ignores rows with environment = 'test'
-- once the live key is configured (services/proAccess.ts); this
-- replaces apply_razorpay_payment with the one-line stacking change
-- so the live grant starts from now instead of the test expiry.
-- Safe to apply any time after 20261222_razorpay_payments.sql;
-- signature and grants are unchanged.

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
  -- Test-mode isolation (HARDEN-2 P2): a live purchase never stacks
  -- on days granted by a free test-mode payment; it starts from now.
  select case
           when is_pro and not (p_environment = 'live' and environment = 'test')
             then expires_at_ms
         end
    into v_current_expiry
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

revoke all on function public.apply_razorpay_payment(
  text, text, text, text, integer, bigint, bigint, bigint, text
) from public, anon, authenticated;
