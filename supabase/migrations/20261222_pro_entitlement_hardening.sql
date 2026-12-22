-- PR #47 (audit R3-2): same-timestamp webhook replay dedup.
-- The monotonic guard (>=) let an exact replay at the same
-- event_timestamp_ms overwrite state. Now an event at the same
-- timestamp applies only when its event id differs from the last
-- applied one; an exact replay is a no-op. Newer events still win,
-- older events still lose. Signature unchanged.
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
  where excluded.last_event_at_ms > pro_entitlements.last_event_at_ms
     or (
       excluded.last_event_at_ms = pro_entitlements.last_event_at_ms
       and excluded.last_event_id is distinct from pro_entitlements.last_event_id
     );
$$;

revoke all on function public.apply_pro_entitlement(
  text, boolean, bigint, text, text, text, text, bigint, text
) from public, anon, authenticated;
