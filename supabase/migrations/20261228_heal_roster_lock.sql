-- ============================================================
-- Heal the roster under the session lock (hardening T-024).
--
-- heal_session_roster re-creates the host / first-joiner rows from
-- the sessions row. The heartbeat now calls it directly, so it must
-- not act on a sessions row that leave_session is changing: without
-- the lock it could read the old creator/partner, wait for the leave
-- to commit, and then put the leaver back on the roster.
--
-- Safe for the existing callers: join/leave/end/lock/rotate already
-- hold this same row lock, and re-locking a row inside one
-- transaction is a no-op. No data or schema change.
--
-- Apply order: any time after 20261227_session_participants_phase2.
-- The backend works with or without it (only the race stays open).
--
-- ROLLBACK: re-run the heal_session_roster definition from
-- 20261227_session_participants_phase2.sql.
-- ============================================================
create or replace function public.heal_session_roster(p_session_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_session record;
  v_color integer;
begin
  select * into v_session from public.sessions where id = p_session_id
  for update;
  if not found then
    return;
  end if;

  insert into public.session_participants
    (session_id, user_id, role, joined_at, last_seen_at, color_index)
  values
    (v_session.id, v_session.creator_id, 'host',
     v_session.created_at, v_session.creator_last_seen_at, 0)
  on conflict do nothing;

  if v_session.partner_id is not null then
    select min(c) into v_color
    from generate_series(1, 4) as c
    where not exists (
      select 1 from public.session_participants sp
      where sp.session_id = v_session.id and sp.color_index = c
    );
    insert into public.session_participants
      (session_id, user_id, role, joined_at, last_seen_at, color_index)
    values
      (v_session.id, v_session.partner_id, 'member',
       coalesce(v_session.activated_at, v_session.created_at),
       v_session.partner_last_seen_at, coalesce(v_color, 1))
    on conflict do nothing;
  end if;
end;
$$;

revoke execute on function public.heal_session_roster(uuid)
  from public, anon, authenticated;
grant execute on function public.heal_session_roster(uuid)
  to service_role;
