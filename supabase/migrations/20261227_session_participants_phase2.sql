-- ============================================================
-- Migration: 20261227_session_participants_phase2.sql
-- Parallel Drive — 5-device Phase 2 backend (leave vs end-for-all,
-- host transfer, join lock / code rotate, old-app group gate)
--
-- APPLY ORDER (mandatory): Phase 1 migration
-- (20261227_session_participants.sql) first, then THIS migration,
-- then deploy the Phase 2 backend. Abhay applies this in the
-- Supabase SQL editor before deploy. The Phase 2 backend selects
-- sessions.joins_locked and calls the RPCs below with no
-- non-atomic fallback: a missing column/RPC answers an honest
-- 503 MIGRATION_PENDING.
--
-- Old-backend compatibility while this migration is applied but
-- the backend is not yet deployed: joins_locked defaults false
-- (no behaviour change), and join_session_by_code keeps working
-- for the old 3-argument call via a defaulted 4th parameter —
-- with p_supports_group defaulting false, an old app is already
-- refused from >2 sessions (UPDATE_REQUIRED) at the DB layer.
--
-- Idempotent: safe to run more than once (IF NOT EXISTS /
-- CREATE OR REPLACE / DROP ... IF EXISTS throughout).
--
-- Rollback: redeploy the Phase 1 backend first, then optionally
-- drop leave_session / end_session_for_all / set_joins_locked /
-- rotate_session_code / session_roster_jsonb /
-- heal_session_roster and the joins_locked column, and re-run
-- the join_session_by_code definition from the Phase 1 migration
-- to restore the 3-argument RPC.
-- ============================================================

-- ─── 1. Join lock ────────────────────────────────────────────
-- Host control: while true, NEW joins by code are refused
-- (JOINS_LOCKED). Existing members rejoining (reconnect) are
-- never locked out. Default false = today's behaviour.
alter table public.sessions
  add column if not exists joins_locked boolean not null default false;
update public.sessions set joins_locked = false where joins_locked is null;
alter table public.sessions alter column joins_locked set default false;
alter table public.sessions alter column joins_locked set not null;

comment on column public.sessions.joins_locked is
  'Host has locked new joins by code. Existing participants may still rejoin/reconnect. Set via set_joins_locked (host only).';

-- ─── 2. Shared roster helpers (service_role only) ────────────
-- Roster JSON in the exact wire shape the backend returns.
create or replace function public.session_roster_jsonb(p_session_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_agg(
    jsonb_build_object(
      'userId', sp.user_id,
      'displayName', coalesce(u.display_name, 'Driver'),
      'role', sp.role,
      'colorIndex', sp.color_index,
      'joinedAt', sp.joined_at,
      'lastSeenAt', sp.last_seen_at
    ) order by sp.joined_at, sp.color_index
  ), '[]'::jsonb)
  from public.session_participants sp
  left join public.users u on u.id = sp.user_id
  where sp.session_id = p_session_id;
$$;

revoke execute on function public.session_roster_jsonb(uuid)
  from public, anon, authenticated;
grant execute on function public.session_roster_jsonb(uuid)
  to service_role;

-- Materialise host (+ mirrored first joiner) participant rows for
-- a session created/joined by an old backend. Caller MUST hold
-- the session row lock (select ... for update) so capacity and
-- succession accounting is exact. No-op when rows already exist.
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
  select * into v_session from public.sessions where id = p_session_id;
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

-- ─── 3. Atomic join v2: lock + old-app group gate ────────────
-- Phase 1 contract plus:
--   * p_supports_group: client declared the group_sessions_v1
--     capability. Absent/false (every old app) + max > 2 is
--     refused UPDATE_REQUIRED with no session id, roster,
--     destination, or capacity in the payload — an old app must
--     never share its exact location with members it cannot see.
--     Checked before rejoin too (a downgraded client reconnecting
--     into a group is refused the same way), but after the
--     ended/expired checks so dead sessions stay indistinguishable.
--   * joins_locked refuses NEW members (JOINS_LOCKED); existing
--     members rejoin free even while locked or full.
--   * Success payload gains hostId + joinsLocked for broadcasts.
drop function if exists public.join_session_by_code(text, uuid, text);

create or replace function public.join_session_by_code(
  p_code text,
  p_user_id uuid,
  p_display_name text,
  p_supports_group boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_session record;
  v_existing record;
  v_count integer;
  v_color integer;
  v_now timestamptz := now();
  v_roster jsonb;
begin
  if p_code is null or length(trim(p_code)) <> 6 or p_user_id is null then
    return jsonb_build_object('success', false, 'code', 'SESSION_NOT_FOUND');
  end if;

  select *
  into v_session
  from public.sessions
  where code = upper(trim(p_code))
  for update;

  if not found or v_session.status = 'ended' then
    return jsonb_build_object('success', false, 'code', 'SESSION_NOT_FOUND');
  end if;

  if v_session.status = 'waiting'
     and v_session.created_at <= v_now - interval '2 hours' then
    update public.sessions
    set status = 'ended', ended_at = v_now,
        termination_reason = 'waiting_timeout'
    where id = v_session.id;
    return jsonb_build_object('success', false, 'code', 'SESSION_EXPIRED');
  end if;

  if v_session.status = 'active'
     and (
       (v_session.lease_expires_at is not null and v_session.lease_expires_at <= v_now)
       or (v_session.max_expires_at is not null and v_session.max_expires_at <= v_now)
       or (v_session.scheduled_end_at is not null and v_session.scheduled_end_at <= v_now)
     ) then
    return jsonb_build_object('success', false, 'code', 'SESSION_NOT_FOUND');
  end if;

  -- Old-app group gate (no-leak: code only, nothing about the
  -- session beyond "update to join this kind of drive").
  if v_session.max_participants > 2
     and coalesce(p_supports_group, false) is not true then
    return jsonb_build_object('success', false, 'code', 'UPDATE_REQUIRED');
  end if;

  if v_session.creator_id = p_user_id then
    return jsonb_build_object('success', false, 'code', 'CANNOT_JOIN_OWN_SESSION');
  end if;

  -- Idempotent rejoin: already on the roster (or the mirrored
  -- first joiner) rejoins free, even when full or joins-locked.
  select * into v_existing
  from public.session_participants
  where session_id = v_session.id and user_id = p_user_id;

  if found or v_session.partner_id = p_user_id then
    perform public.heal_session_roster(v_session.id);

    insert into public.users (id, display_name)
    values (p_user_id, p_display_name)
    on conflict (id) do update set display_name = excluded.display_name;

    update public.session_participants
    set last_seen_at = v_now
    where session_id = v_session.id and user_id = p_user_id;

    if v_session.partner_id = p_user_id then
      update public.sessions
      set partner_last_seen_at = v_now
      where id = v_session.id
      returning * into v_session;
    end if;

    return jsonb_build_object(
      'success', true,
      'rejoined', true,
      'sessionId', v_session.id,
      'creatorId', v_session.creator_id,
      'hostId', v_session.creator_id,
      'partnerId', v_session.partner_id,
      'status', v_session.status,
      'maxParticipants', v_session.max_participants,
      'joinsLocked', v_session.joins_locked,
      'activatedAt', v_session.activated_at,
      'leaseExpiresAt', v_session.lease_expires_at,
      'maxExpiresAt', v_session.max_expires_at,
      'destinationName', v_session.destination_name,
      'destinationLat', v_session.destination_lat,
      'destinationLng', v_session.destination_lng,
      'destinationVersion', coalesce(v_session.destination_version, 0),
      'participants', public.session_roster_jsonb(v_session.id)
    );
  end if;

  -- Host locked new joins. Checked before any write, so a
  -- refused join changes nothing.
  if v_session.joins_locked then
    return jsonb_build_object('success', false, 'code', 'JOINS_LOCKED');
  end if;

  perform public.heal_session_roster(v_session.id);

  select count(*) into v_count
  from public.session_participants
  where session_id = v_session.id;

  if v_count >= v_session.max_participants then
    return jsonb_build_object('success', false, 'code', 'SESSION_FULL');
  end if;

  select min(c) into v_color
  from generate_series(1, 4) as c
  where not exists (
    select 1 from public.session_participants sp
    where sp.session_id = v_session.id and sp.color_index = c
  );

  if v_color is null then
    return jsonb_build_object('success', false, 'code', 'SESSION_FULL');
  end if;

  insert into public.users (id, display_name)
  values (p_user_id, p_display_name)
  on conflict (id) do update set display_name = excluded.display_name;

  insert into public.session_participants
    (session_id, user_id, role, joined_at, last_seen_at, color_index)
  values (v_session.id, p_user_id, 'member', v_now, v_now, v_color);

  if v_session.status = 'waiting' then
    -- First activation only: stamp lease/max exactly once.
    update public.sessions
    set status = 'active',
        activated_at = v_now,
        lease_expires_at = v_now + interval '6 hours',
        max_expires_at = v_now + interval '24 hours',
        partner_id = coalesce(partner_id, p_user_id),
        partner_last_seen_at = case
          when partner_id is null then v_now
          else partner_last_seen_at
        end
    where id = v_session.id
    returning * into v_session;
  elsif v_session.partner_id is null then
    update public.sessions
    set partner_id = p_user_id, partner_last_seen_at = v_now
    where id = v_session.id
    returning * into v_session;
  end if;

  return jsonb_build_object(
    'success', true,
    'rejoined', false,
    'sessionId', v_session.id,
    'creatorId', v_session.creator_id,
    'hostId', v_session.creator_id,
    'partnerId', v_session.partner_id,
    'status', v_session.status,
    'maxParticipants', v_session.max_participants,
    'joinsLocked', v_session.joins_locked,
    'activatedAt', v_session.activated_at,
    'leaseExpiresAt', v_session.lease_expires_at,
    'maxExpiresAt', v_session.max_expires_at,
    'destinationName', v_session.destination_name,
    'destinationLat', v_session.destination_lat,
    'destinationLng', v_session.destination_lng,
    'destinationVersion', coalesce(v_session.destination_version, 0),
    'participants', public.session_roster_jsonb(v_session.id)
  );
end;
$$;

revoke execute on function public.join_session_by_code(text, uuid, text, boolean)
  from public, anon, authenticated;
grant execute on function public.join_session_by_code(text, uuid, text, boolean)
  to service_role;

comment on function public.join_session_by_code(text, uuid, text, boolean) is
  'Atomic session join (service_role only): locks the session row, validates live status, old-app group gate (UPDATE_REQUIRED, no-leak), idempotent rejoin (bypasses lock/full), joins_locked gate (JOINS_LOCKED), capacity vs max_participants, colour assignment, partner_id mirror (first joiner), activation + lease on first join only. Returns roster jsonb or a no-leak error code.';

-- ─── 4. Leave (with host transfer) ───────────────────────────
-- Leave = delete own participant row + own location row; the
-- drive continues for everyone else. Mirrors are recomputed in
-- the same transaction so the legacy creator_id/partner_id
-- fallback in is_live_session_member can never resurrect the
-- leaver. Host leaving transfers host to the longest-present
-- remaining member: role 'host', colour slot 0 (invariant:
-- exactly one colour-0 row, the host; the successor''s old slot
-- frees for a future joiner), creator_id mirror follows.
-- Last person leaving ends the session. Music authority held by
-- the leaver passes to the (new) host; their pending route
-- proposals expire. Returns the remaining roster so the client
-- can broadcast participant_left with authoritative state.
create or replace function public.leave_session(
  p_session_id uuid,
  p_user_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_session record;
  v_me record;
  v_was_host boolean;
  v_remaining integer;
  v_successor record;
  v_host_id uuid;
  v_mirror record;
  v_now timestamptz := now();
begin
  if p_session_id is null or p_user_id is null then
    return jsonb_build_object('success', false, 'code', 'NOT_FOUND');
  end if;

  select * into v_session
  from public.sessions
  where id = p_session_id
  for update;

  if not found then
    return jsonb_build_object('success', false, 'code', 'NOT_FOUND');
  end if;

  if not (
    exists (
      select 1 from public.session_participants sp
      where sp.session_id = p_session_id and sp.user_id = p_user_id
    )
    or v_session.creator_id = p_user_id
    or v_session.partner_id = p_user_id
  ) then
    return jsonb_build_object('success', false, 'code', 'NOT_PARTICIPANT');
  end if;

  perform public.heal_session_roster(p_session_id);

  select * into v_me
  from public.session_participants
  where session_id = p_session_id and user_id = p_user_id;

  v_was_host := coalesce(v_me.role = 'host', false)
                or v_session.creator_id = p_user_id;

  if v_session.status = 'ended' then
    return jsonb_build_object(
      'success', true,
      'left', false,
      'alreadyEnded', true,
      'ended', true,
      'sessionId', v_session.id,
      'status', 'ended',
      'wasHost', v_was_host,
      'hostTransferred', false,
      'previousHostId', v_session.creator_id,
      'newHostId', null,
      'hostId', v_session.creator_id,
      'leftUserId', p_user_id,
      'maxParticipants', v_session.max_participants,
      'joinsLocked', v_session.joins_locked,
      'participants', public.session_roster_jsonb(p_session_id)
    );
  end if;

  delete from public.session_locations
  where session_id = p_session_id and user_id = p_user_id;

  delete from public.session_participants
  where session_id = p_session_id and user_id = p_user_id;

  -- A leaver''s pending proposals die with their membership.
  update public.session_route_proposals
  set status = 'expired'
  where session_id = p_session_id
    and created_by = p_user_id
    and status = 'pending';

  select count(*) into v_remaining
  from public.session_participants
  where session_id = p_session_id;

  if v_remaining = 0 then
    delete from public.session_locations where session_id = p_session_id;
    update public.sessions
    set status = 'ended', ended_at = v_now,
        termination_reason = 'user_ended',
        partner_id = null
    where id = p_session_id
    returning * into v_session;

    return jsonb_build_object(
      'success', true,
      'left', true,
      'alreadyEnded', false,
      'ended', true,
      'sessionId', v_session.id,
      'status', 'ended',
      'wasHost', v_was_host,
      'hostTransferred', false,
      'previousHostId', v_session.creator_id,
      'newHostId', null,
      'hostId', v_session.creator_id,
      'leftUserId', p_user_id,
      'maxParticipants', v_session.max_participants,
      'joinsLocked', v_session.joins_locked,
      'participants', '[]'::jsonb
    );
  end if;

  if v_was_host then
    -- Longest-present remaining member succeeds.
    select * into v_successor
    from public.session_participants
    where session_id = p_session_id
    order by joined_at, color_index
    limit 1;

    update public.session_participants
    set role = 'member'
    where session_id = p_session_id and role = 'host';

    update public.session_participants
    set role = 'host', color_index = 0
    where session_id = p_session_id and user_id = v_successor.user_id;

    v_host_id := v_successor.user_id;

    update public.sessions
    set creator_id = v_host_id,
        creator_last_seen_at = v_successor.last_seen_at
    where id = p_session_id;
  else
    v_host_id := v_session.creator_id;
  end if;

  -- Legacy mirror = longest-present member who is not the host
  -- (null when the host is now alone). Recomputed on every
  -- leave so it never points at the leaver.
  select * into v_mirror
  from public.session_participants
  where session_id = p_session_id and user_id <> v_host_id
  order by joined_at, color_index
  limit 1;

  update public.sessions
  set partner_id = v_mirror.user_id,
      partner_last_seen_at = v_mirror.last_seen_at
  where id = p_session_id
  returning * into v_session;

  -- Music authority must never point at an ex-member.
  update public.session_music_state
  set playback_authority_user_id = v_host_id
  where session_id = p_session_id
    and playback_authority_user_id = p_user_id;

  return jsonb_build_object(
    'success', true,
    'left', true,
    'alreadyEnded', false,
    'ended', false,
    'sessionId', v_session.id,
    'status', v_session.status,
    'wasHost', v_was_host,
    'hostTransferred', v_was_host,
    'previousHostId', case when v_was_host then p_user_id else v_host_id end,
    'newHostId', case when v_was_host then v_host_id else null end,
    'hostId', v_host_id,
    'leftUserId', p_user_id,
    'maxParticipants', v_session.max_participants,
    'joinsLocked', v_session.joins_locked,
    'participants', public.session_roster_jsonb(p_session_id)
  );
end;
$$;

revoke execute on function public.leave_session(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.leave_session(uuid, uuid)
  to service_role;

comment on function public.leave_session(uuid, uuid) is
  'Atomic leave (service_role only): deletes own participant + location rows, expires own pending proposals, transfers host to longest-present remaining member (role host, colour 0, creator_id mirror) when the host leaves, recomputes partner_id mirror, passes music authority to the host, ends the session when the last member leaves. Returns remaining roster for the client participant_left broadcast.';

-- ─── 5. End for all (host only in group sessions) ────────────
-- Group (>2): host only; members use leave_session. Legacy
-- 2-driver: either participant may end (old apps have no leave
-- action and their End button must keep working). Ends the
-- session and deletes ALL location rows immediately; participant
-- rows are retained until cleanup so already-ended answers and
-- ex-participant checks stay consistent.
create or replace function public.end_session_for_all(
  p_session_id uuid,
  p_actor_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_session record;
  v_is_host boolean;
  v_now timestamptz := now();
begin
  if p_session_id is null or p_actor_id is null then
    return jsonb_build_object('success', false, 'code', 'NOT_FOUND');
  end if;

  select * into v_session
  from public.sessions
  where id = p_session_id
  for update;

  if not found then
    return jsonb_build_object('success', false, 'code', 'NOT_FOUND');
  end if;

  if not (
    exists (
      select 1 from public.session_participants sp
      where sp.session_id = p_session_id and sp.user_id = p_actor_id
    )
    or v_session.creator_id = p_actor_id
    or v_session.partner_id = p_actor_id
  ) then
    return jsonb_build_object('success', false, 'code', 'NOT_PARTICIPANT');
  end if;

  perform public.heal_session_roster(p_session_id);

  if v_session.status = 'ended' then
    return jsonb_build_object(
      'success', true,
      'ended', true,
      'alreadyEnded', true,
      'sessionId', v_session.id,
      'status', 'ended',
      'hostId', v_session.creator_id,
      'maxParticipants', v_session.max_participants,
      'joinsLocked', v_session.joins_locked,
      'participants', public.session_roster_jsonb(p_session_id)
    );
  end if;

  v_is_host := v_session.creator_id = p_actor_id
    or exists (
      select 1 from public.session_participants sp
      where sp.session_id = p_session_id
        and sp.user_id = p_actor_id
        and sp.role = 'host'
    );

  if v_session.max_participants > 2 and not v_is_host then
    return jsonb_build_object('success', false, 'code', 'NOT_HOST');
  end if;

  delete from public.session_locations where session_id = p_session_id;

  update public.sessions
  set status = 'ended', ended_at = v_now,
      termination_reason = 'user_ended'
  where id = p_session_id
  returning * into v_session;

  return jsonb_build_object(
    'success', true,
    'ended', true,
    'alreadyEnded', false,
    'sessionId', v_session.id,
    'status', 'ended',
    'hostId', v_session.creator_id,
    'maxParticipants', v_session.max_participants,
    'joinsLocked', v_session.joins_locked,
    'participants', public.session_roster_jsonb(p_session_id)
  );
end;
$$;

revoke execute on function public.end_session_for_all(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.end_session_for_all(uuid, uuid)
  to service_role;

comment on function public.end_session_for_all(uuid, uuid) is
  'Atomic end-for-all (service_role only): host only when max_participants > 2 (NOT_HOST otherwise; members leave instead), either participant in a legacy 2-driver session. Deletes all location rows, marks ended/user_ended, returns roster at end.';

-- ─── 6. Join lock toggle (host only) ─────────────────────────
create or replace function public.set_joins_locked(
  p_session_id uuid,
  p_actor_id uuid,
  p_locked boolean
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_session record;
  v_is_host boolean;
begin
  if p_session_id is null or p_actor_id is null or p_locked is null then
    return jsonb_build_object('success', false, 'code', 'NOT_FOUND');
  end if;

  select * into v_session
  from public.sessions
  where id = p_session_id
  for update;

  if not found then
    return jsonb_build_object('success', false, 'code', 'NOT_FOUND');
  end if;

  if not (
    exists (
      select 1 from public.session_participants sp
      where sp.session_id = p_session_id and sp.user_id = p_actor_id
    )
    or v_session.creator_id = p_actor_id
    or v_session.partner_id = p_actor_id
  ) then
    return jsonb_build_object('success', false, 'code', 'NOT_PARTICIPANT');
  end if;

  if v_session.status = 'ended' then
    return jsonb_build_object('success', false, 'code', 'SESSION_ENDED');
  end if;

  v_is_host := v_session.creator_id = p_actor_id
    or exists (
      select 1 from public.session_participants sp
      where sp.session_id = p_session_id
        and sp.user_id = p_actor_id
        and sp.role = 'host'
    );

  if not v_is_host then
    return jsonb_build_object('success', false, 'code', 'NOT_HOST');
  end if;

  perform public.heal_session_roster(p_session_id);

  update public.sessions
  set joins_locked = p_locked
  where id = p_session_id
  returning * into v_session;

  return jsonb_build_object(
    'success', true,
    'sessionId', v_session.id,
    'status', v_session.status,
    'hostId', v_session.creator_id,
    'joinsLocked', v_session.joins_locked,
    'maxParticipants', v_session.max_participants,
    'participants', public.session_roster_jsonb(p_session_id)
  );
end;
$$;

revoke execute on function public.set_joins_locked(uuid, uuid, boolean)
  from public, anon, authenticated;
grant execute on function public.set_joins_locked(uuid, uuid, boolean)
  to service_role;

comment on function public.set_joins_locked(uuid, uuid, boolean) is
  'Host-only join lock toggle (service_role only). Idempotent. Locked sessions refuse new code joins (JOINS_LOCKED) but never block existing-member rejoin.';

-- ─── 7. Code rotate (host only) ──────────────────────────────
-- The backend generates the candidate code (CSPRNG) and retries
-- on CODE_TAKEN. Uniqueness is checked against every non-ended
-- session (join looks codes up across waiting AND active), under
-- an advisory lock on the candidate so two concurrent rotates
-- cannot claim the same code. Rotating does not change the lock
-- state: a locked session stays locked until the host unlocks.
create or replace function public.rotate_session_code(
  p_session_id uuid,
  p_actor_id uuid,
  p_new_code text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_session record;
  v_is_host boolean;
  v_code text := upper(trim(coalesce(p_new_code, '')));
begin
  if p_session_id is null or p_actor_id is null then
    return jsonb_build_object('success', false, 'code', 'NOT_FOUND');
  end if;

  if v_code !~ '^[A-Z0-9]{6}$' then
    return jsonb_build_object('success', false, 'code', 'INVALID_CODE');
  end if;

  select * into v_session
  from public.sessions
  where id = p_session_id
  for update;

  if not found then
    return jsonb_build_object('success', false, 'code', 'NOT_FOUND');
  end if;

  if not (
    exists (
      select 1 from public.session_participants sp
      where sp.session_id = p_session_id and sp.user_id = p_actor_id
    )
    or v_session.creator_id = p_actor_id
    or v_session.partner_id = p_actor_id
  ) then
    return jsonb_build_object('success', false, 'code', 'NOT_PARTICIPANT');
  end if;

  if v_session.status = 'ended' then
    return jsonb_build_object('success', false, 'code', 'SESSION_ENDED');
  end if;

  v_is_host := v_session.creator_id = p_actor_id
    or exists (
      select 1 from public.session_participants sp
      where sp.session_id = p_session_id
        and sp.user_id = p_actor_id
        and sp.role = 'host'
    );

  if not v_is_host then
    return jsonb_build_object('success', false, 'code', 'NOT_HOST');
  end if;

  perform pg_advisory_xact_lock(hashtext('session_code:' || v_code));

  if v_code = v_session.code
     or exists (
       select 1 from public.sessions s
       where s.code = v_code
         and s.status <> 'ended'
         and s.id <> p_session_id
     ) then
    return jsonb_build_object('success', false, 'code', 'CODE_TAKEN');
  end if;

  perform public.heal_session_roster(p_session_id);

  update public.sessions
  set code = v_code
  where id = p_session_id
  returning * into v_session;

  return jsonb_build_object(
    'success', true,
    'sessionId', v_session.id,
    'status', v_session.status,
    'hostId', v_session.creator_id,
    'code', v_session.code,
    'joinsLocked', v_session.joins_locked,
    'maxParticipants', v_session.max_participants,
    'participants', public.session_roster_jsonb(p_session_id)
  );
end;
$$;

revoke execute on function public.rotate_session_code(uuid, uuid, text)
  from public, anon, authenticated;
grant execute on function public.rotate_session_code(uuid, uuid, text)
  to service_role;

comment on function public.rotate_session_code(uuid, uuid, text) is
  'Host-only session code rotation (service_role only): candidate code must be unique across non-ended sessions (advisory-locked check, CODE_TAKEN for backend retry). Lock state is unchanged by rotation.';
