-- ============================================================
-- Host handover prefers an online driver (2026-12-30).
--
-- leave_session previously handed the host role to the
-- longest-present remaining member, even one whose phone had
-- been offline for hours — the new host could not extend,
-- lock joins, or end the drive. Successor is now the
-- longest-present member seen in the last 2 minutes
-- (session_participants.last_seen_at, heartbeat-stamped; 2
-- minutes is the roster offline threshold), falling back to
-- longest-present overall when nobody is online. Everything
-- else in the function is byte-identical to
-- 20261227_session_participants_phase2.sql.
--
-- Apply order: any time after
-- 20261227_session_participants_phase2.sql (and after
-- 20261228_heal_roster_lock.sql if that is already applied;
-- this file does not touch heal_session_roster). The backend
-- works with or without it — only the successor choice
-- changes. Idempotent: safe to re-run.
--
-- ROLLBACK: re-run the leave_session definition (and its
-- revoke/grant/comment) from
-- 20261227_session_participants_phase2.sql.
-- ============================================================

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
    -- Longest-present ONLINE remaining member succeeds (seen in
    -- the last 2 minutes, the roster offline threshold), so the
    -- drive is handed to a phone that is actually there. When
    -- nobody is online, longest-present overall (old behaviour).
    select * into v_successor
    from public.session_participants
    where session_id = p_session_id
    order by (last_seen_at is not null
              and last_seen_at > v_now - interval '2 minutes') desc,
             joined_at, color_index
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
  'Atomic leave (service_role only): deletes own participant + location rows, expires own pending proposals, transfers host to the longest-present online remaining member (last_seen_at within 2 minutes; longest-present overall when nobody is online) (role host, colour 0, creator_id mirror) when the host leaves, recomputes partner_id mirror, passes music authority to the host, ends the session when the last member leaves. Returns remaining roster for the client participant_left broadcast.';
