-- ============================================================
-- Migration: 20261227_session_participants.sql
-- Parallel Drive — 5-device Phase 1 foundation (schema + RLS + join RPC)
--
-- APPLY ORDER (mandatory): run this migration in the Supabase SQL
-- editor BEFORE deploying the Phase 1 backend. The new backend
-- selects sessions.max_participants, inserts the host participant
-- row on create, and joins exclusively through join_session_by_code
-- (no non-atomic fallback: a missing RPC answers 503
-- MIGRATION_PENDING rather than racing a count-then-insert).
--
-- Behaviour is unchanged until a later phase flips capacity:
-- sessions.max_participants defaults to 2, so every existing and
-- newly created (old-app) session is still a 2-driver drive.
-- sessions.partner_id remains as a mirror of the FIRST joiner for
-- old apps; it is dropped in a later phase after they age out.
--
-- Idempotent: safe to run more than once. Every statement either
-- uses IF NOT EXISTS / CREATE OR REPLACE / DROP POLICY IF EXISTS,
-- or is a backfill guarded by ON CONFLICT DO NOTHING.
--
-- Rollback: see the PR body. In short: redeploy the previous
-- backend first (it ignores the new table/columns), then optionally
-- drop join_session_by_code + session_participants and the two new
-- columns, and re-run 20261212_location_write_policies.sql plus the
-- policy/RPC definitions from 20261104 to restore the old checks.
-- ============================================================

-- ─── 1. Session capacity ─────────────────────────────────────
-- Default 2 = today's behaviour. 5-mode is created only when a
-- (future) client explicitly asks for it; no UI exposes it yet.
alter table public.sessions
  add column if not exists max_participants integer not null default 2;
-- Normalise in case the column pre-existed nullable (a NULL cap
-- would make the join capacity check never fire).
update public.sessions set max_participants = 2 where max_participants is null;
alter table public.sessions alter column max_participants set default 2;
alter table public.sessions alter column max_participants set not null;

do $$
begin
  alter table public.sessions
    add constraint sessions_max_participants_range
    check (max_participants between 2 and 5);
exception
  when duplicate_object then null;
end $$;

comment on column public.sessions.max_participants is
  'Maximum drivers in this session (2..5). Default 2 keeps 2-device behaviour; raised only by explicit create request in a later phase.';

-- ─── 2. Participants table ───────────────────────────────────
-- One row per driver per session. color_index is assigned by the
-- server at join and is stable for the life of the session:
-- 0 = host (renders as "me"/cobalt on own device, never a puck
-- colour for others), 1 = first joiner (existing mint partner
-- look), 2 = violet, 3 = rose, 4 = cyan. Colour is never the sole
-- identity signal in the UI (initials + name always ride along).
create table if not exists public.session_participants (
  session_id  uuid        not null references public.sessions(id) on delete cascade,
  user_id     uuid        not null references public.users(id)    on delete cascade,
  role        text        not null check (role in ('host', 'member')),
  joined_at   timestamptz not null default now(),
  last_seen_at timestamptz,
  color_index integer     not null check (color_index between 0 and 4),
  primary key (session_id, user_id),
  constraint session_participants_color_unique unique (session_id, color_index)
);

create index if not exists idx_session_participants_user
  on public.session_participants(user_id);

alter table public.session_participants enable row level security;

comment on table public.session_participants is
  'Roster for a session (host + up to 4 members). Written only by the backend (service_role) and join_session_by_code; clients may SELECT the roster of a live session they belong to, nothing else.';
comment on column public.session_participants.color_index is
  'Server-assigned stable colour slot: 0 host, 1..4 members in join order.';

-- ─── 3. Backfill from the legacy creator/partner columns ─────
-- Host first, then the mirrored first joiner. Sessions created by
-- the OLD backend between this migration and the backend deploy
-- will miss rows here; is_live_session_member keeps a legacy
-- fallback (section 5) and join_session_by_code self-heals the
-- roster under the session row lock, so that window is safe.
insert into public.session_participants
  (session_id, user_id, role, joined_at, last_seen_at, color_index)
select s.id, s.creator_id, 'host', s.created_at, s.creator_last_seen_at, 0
from public.sessions s
on conflict do nothing;

insert into public.session_participants
  (session_id, user_id, role, joined_at, last_seen_at, color_index)
select s.id, s.partner_id, 'member',
       coalesce(s.activated_at, s.created_at), s.partner_last_seen_at, 1
from public.sessions s
where s.partner_id is not null
on conflict do nothing;

-- ─── 4. Pro seat tier (pricing groundwork, not enforced yet) ─
-- Current Pro covers a 2-driver session. A future Convoy pass
-- covering up to 5 becomes a pricing change, not a schema change.
-- Nothing reads this column in Phase 1: one member's Pro still
-- covers the session exactly as today.
alter table public.pro_entitlements
  add column if not exists seat_tier integer not null default 2;
update public.pro_entitlements set seat_tier = 2 where seat_tier is null;
alter table public.pro_entitlements alter column seat_tier set default 2;
alter table public.pro_entitlements alter column seat_tier set not null;

do $$
begin
  alter table public.pro_entitlements
    add constraint pro_entitlements_seat_tier_range
    check (seat_tier between 2 and 5);
exception
  when duplicate_object then null;
end $$;

comment on column public.pro_entitlements.seat_tier is
  'Max session size this entitlement covers (2 = current Pro, 5 = future Convoy pass). Not enforced in Phase 1.';

-- ─── 5. Live-session membership predicate, roster-based ──────
-- Same contract as 20261212: SECURITY DEFINER (no RLS recursion),
-- answers only for the caller (p_user_id must equal auth.uid()),
-- ended/expired sessions excluded exactly as before (waiting
-- inside the 2h join window, or active with no expiry passed).
-- Membership now comes from session_participants, with a legacy
-- creator_id/partner_id fallback so sessions created by the old
-- backend (no participant rows yet) keep working pre/post
-- backfill. Remove the fallback when partner_id is dropped.
-- NOTE for a future leave feature: leaving must delete the
-- participant row AND clear the partner_id mirror if it points at
-- the leaver, or this fallback would keep them a member.
create or replace function public.is_live_session_member(
  p_session_id uuid,
  p_user_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select p_user_id = auth.uid() and exists (
    select 1
    from public.sessions s
    where s.id = p_session_id
      and (
        exists (
          select 1
          from public.session_participants sp
          where sp.session_id = s.id
            and sp.user_id = p_user_id
        )
        or s.creator_id = p_user_id
        or s.partner_id = p_user_id
      )
      and (
        (s.status = 'waiting' and s.created_at > now() - interval '2 hours')
        or (
          s.status = 'active'
          and (s.lease_expires_at is null or s.lease_expires_at > now())
          and (s.max_expires_at is null or s.max_expires_at > now())
          and (s.scheduled_end_at is null or s.scheduled_end_at > now())
        )
      )
  );
$$;

revoke execute on function public.is_live_session_member(uuid, uuid) from public, anon;
grant execute on function public.is_live_session_member(uuid, uuid) to authenticated, service_role;

-- ─── 6. Policies ─────────────────────────────────────────────
-- Participants: members of a live session may read the roster.
-- Routed through the SECURITY DEFINER helper so this policy never
-- recurses into itself. No client INSERT/UPDATE/DELETE policy at
-- all: roster writes are backend/RPC only.
drop policy if exists "participants_select_live_member" on public.session_participants;
create policy "participants_select_live_member"
  on public.session_participants for select
  to authenticated
  using (public.is_live_session_member(session_id, auth.uid()));

revoke all on public.session_participants from public, anon, authenticated;
grant select on public.session_participants to authenticated;
grant all on public.session_participants to service_role;

-- Sessions: same live-member read as 20261212, now roster-based
-- (members 3-5 can read the session row / postgres_changes).
drop policy if exists "sessions_select_participant" on public.sessions;
drop policy if exists "sessions_select_live_participant" on public.sessions;
create policy "sessions_select_live_participant"
  on public.sessions for select
  to authenticated
  using (public.is_live_session_member(id, auth.uid()));

-- Music snapshot: live members only. This also adds the expiry
-- gate the old waiting/active check lacked (F9 alignment).
drop policy if exists "music_state_select_participant" on public.session_music_state;
create policy "music_state_select_participant"
  on public.session_music_state for select
  to authenticated
  using (public.is_live_session_member(session_id, auth.uid()));

-- Route proposals: live members of an ACTIVE session (preserves
-- the old active-only semantics, adds roster + expiry).
drop policy if exists "route_proposals_select_participant" on public.session_route_proposals;
create policy "route_proposals_select_participant"
  on public.session_route_proposals for select
  to authenticated
  using (
    public.is_live_session_member(session_id, auth.uid())
    and exists (
      select 1 from public.sessions s
      where s.id = session_id and s.status = 'active'
    )
  );

-- Co-member display names. The helper only answers for the
-- caller, so the target user's membership is checked directly
-- here (roster, with the same legacy fallback), and — unlike the
-- original policy — the session must still be LIVE: an
-- ex-partner's name stops being readable when the drive ends or
-- expires, matching every other read path.
drop policy if exists "users_select_partner" on public.users;
create policy "users_select_partner"
  on public.users for select
  to authenticated
  using (
    exists (
      select 1
      from public.sessions s
      where (
          (s.status = 'waiting' and s.created_at > now() - interval '2 hours')
          or (
            s.status = 'active'
            and (s.lease_expires_at is null or s.lease_expires_at > now())
            and (s.max_expires_at is null or s.max_expires_at > now())
            and (s.scheduled_end_at is null or s.scheduled_end_at > now())
          )
        )
        and (
          exists (
            select 1 from public.session_participants me
            where me.session_id = s.id and me.user_id = auth.uid()
          )
          or s.creator_id = auth.uid()
          or s.partner_id = auth.uid()
        )
        and (
          exists (
            select 1 from public.session_participants them
            where them.session_id = s.id and them.user_id = users.id
          )
          or s.creator_id = users.id
          or s.partner_id = users.id
        )
    )
  );

-- Location + realtime.messages policies already funnel through
-- is_live_session_member (20261212) and need no change: the
-- redefinition above extends them to the full roster.

-- ─── 7. Atomic join ──────────────────────────────────────────
-- One locked transaction replaces the old conditional-update
-- claim (which could only ever admit one joiner):
--   lock session row -> validate live -> self-heal roster ->
--   idempotent rejoin -> capacity check -> insert member ->
--   mirror partner_id (first joiner only) -> activate on FIRST
--   join only (later joins never re-stamp activated_at/lease).
-- Error codes preserve today's leak profile: SESSION_FULL and
-- SESSION_EXPIRED (waiting) are distinguishable as before;
-- nonexistent / ended / expired-active all answer
-- SESSION_NOT_FOUND with no session id or destination.
-- The display-name upsert happens only on the success path, so a
-- refused join writes nothing.
create or replace function public.join_session_by_code(
  p_code text,
  p_user_id uuid,
  p_display_name text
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

  -- Waiting window (2h) passed: retire the code exactly as the
  -- old backend did, and say so (distinguishable today).
  if v_session.status = 'waiting'
     and v_session.created_at <= v_now - interval '2 hours' then
    update public.sessions
    set status = 'ended', ended_at = v_now,
        termination_reason = 'waiting_timeout'
    where id = v_session.id;
    return jsonb_build_object('success', false, 'code', 'SESSION_EXPIRED');
  end if;

  -- Active but past lease/max/scheduled end: indistinguishable
  -- from not-found, as an active-session join is today.
  if v_session.status = 'active'
     and (
       (v_session.lease_expires_at is not null and v_session.lease_expires_at <= v_now)
       or (v_session.max_expires_at is not null and v_session.max_expires_at <= v_now)
       or (v_session.scheduled_end_at is not null and v_session.scheduled_end_at <= v_now)
     ) then
    return jsonb_build_object('success', false, 'code', 'SESSION_NOT_FOUND');
  end if;

  if v_session.creator_id = p_user_id then
    return jsonb_build_object('success', false, 'code', 'CANNOT_JOIN_OWN_SESSION');
  end if;

  -- Self-heal: sessions created/joined by the old backend after
  -- this migration have no participant rows yet. Materialise host
  -- (+ mirrored first joiner) under the row lock before counting,
  -- so capacity accounting is exact.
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

  -- Idempotent rejoin: already on the roster (or the mirrored
  -- first joiner) rejoins free, even when the session is full.
  select * into v_existing
  from public.session_participants
  where session_id = v_session.id and user_id = p_user_id;

  if found or v_session.partner_id = p_user_id then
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
    into v_roster
    from public.session_participants sp
    left join public.users u on u.id = sp.user_id
    where sp.session_id = v_session.id;

    return jsonb_build_object(
      'success', true,
      'rejoined', true,
      'sessionId', v_session.id,
      'creatorId', v_session.creator_id,
      'partnerId', v_session.partner_id,
      'status', v_session.status,
      'maxParticipants', v_session.max_participants,
      'activatedAt', v_session.activated_at,
      'leaseExpiresAt', v_session.lease_expires_at,
      'maxExpiresAt', v_session.max_expires_at,
      'destinationName', v_session.destination_name,
      'destinationLat', v_session.destination_lat,
      'destinationLng', v_session.destination_lng,
      'destinationVersion', coalesce(v_session.destination_version, 0),
      'participants', v_roster
    );
  end if;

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
    -- Defensive: capacity said there is room but every colour
    -- slot is taken (should be impossible with max <= 5).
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
    -- Active session whose mirror was never set (defensive):
    -- this joiner becomes the mirrored first joiner.
    update public.sessions
    set partner_id = p_user_id, partner_last_seen_at = v_now
    where id = v_session.id
    returning * into v_session;
  end if;
  -- Later joins (member 3-5) touch neither partner_id nor the
  -- lease: the drive's clock started at first activation.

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
  into v_roster
  from public.session_participants sp
  left join public.users u on u.id = sp.user_id
  where sp.session_id = v_session.id;

  return jsonb_build_object(
    'success', true,
    'rejoined', false,
    'sessionId', v_session.id,
    'creatorId', v_session.creator_id,
    'partnerId', v_session.partner_id,
    'status', v_session.status,
    'maxParticipants', v_session.max_participants,
    'activatedAt', v_session.activated_at,
    'leaseExpiresAt', v_session.lease_expires_at,
    'maxExpiresAt', v_session.max_expires_at,
    'destinationName', v_session.destination_name,
    'destinationLat', v_session.destination_lat,
    'destinationLng', v_session.destination_lng,
    'destinationVersion', coalesce(v_session.destination_version, 0),
    'participants', v_roster
  );
end;
$$;

revoke execute on function public.join_session_by_code(text, uuid, text)
  from public, anon, authenticated;
grant execute on function public.join_session_by_code(text, uuid, text)
  to service_role;

comment on function public.join_session_by_code(text, uuid, text) is
  'Atomic session join (service_role only): locks the session row, validates live status, idempotent rejoin, capacity vs max_participants, colour assignment, partner_id mirror (first joiner), activation + lease on first join only. Returns roster jsonb or a no-leak error code.';

-- ─── 8. RPC participant checks -> roster ─────────────────────
-- save_music_state / decide_route_proposal /
-- update_session_destination keep their exact contracts; only
-- the membership test widens from creator/partner to the roster
-- (legacy fallback retained), and save_music_state stops forcing
-- the creator as playback authority: the snapshot now persists
-- the selector/lease holder the backend passes (validated as a
-- participant), fixing the split-brain where a partner-selected
-- track reconnected with the creator as tick authority.

create or replace function public.save_music_state(
  p_session_id                  uuid,
  p_actor_id                    uuid,
  p_expected_revision           integer,
  p_event_id                    text,
  p_song_id                     text,
  p_song_metadata               jsonb,
  p_playback_authority_user_id  uuid,
  p_last_requested_by_user_id   uuid,
  p_position_ms                 integer,
  p_is_playing                  boolean,
  p_start_at_server_ms          bigint
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_session record;
  v_current record;
  v_existing_event record;
  v_incoming_hash text;
  v_legacy_hash text;
  v_authority uuid;
  v_requester uuid;
  v_new_revision integer;
  v_snapshot_json jsonb;
  v_result record;
begin
  -- 1. Lock parent session row to serialize concurrent writes.
  select id, creator_id, partner_id, status
  into v_session
  from public.sessions
  where id = p_session_id
  for update;

  if not found then
    raise exception 'Session not found' using errcode = 'P0002';
  end if;

  if v_session.status = 'ended' then
    raise exception 'Session is ended' using errcode = 'P0003';
  end if;

  -- Membership: roster, with legacy creator/partner fallback.
  if not (
    exists (
      select 1 from public.session_participants sp
      where sp.session_id = p_session_id and sp.user_id = p_actor_id
    )
    or v_session.creator_id = p_actor_id
    or v_session.partner_id = p_actor_id
  ) then
    raise exception 'User is not a participant in this session' using errcode = '42501';
  end if;

  -- Authority is the selector/lease holder, NOT forced to the
  -- creator. It must itself be a participant; default is the
  -- actor (the selector posting their own selection).
  v_authority := coalesce(p_playback_authority_user_id, p_actor_id);
  v_requester := coalesce(p_last_requested_by_user_id, p_actor_id);
  if not (
    exists (
      select 1 from public.session_participants sp
      where sp.session_id = p_session_id and sp.user_id = v_authority
    )
    or v_session.creator_id = v_authority
    or v_session.partner_id = v_authority
  ) then
    raise exception 'Playback authority is not a participant in this session' using errcode = '42501';
  end if;
  if not (
    exists (
      select 1 from public.session_participants sp
      where sp.session_id = p_session_id and sp.user_id = v_requester
    )
    or v_session.creator_id = v_requester
    or v_session.partner_id = v_requester
  ) then
    raise exception 'Requester is not a participant in this session' using errcode = '42501';
  end if;

  -- 2. Canonical payload hash for the idempotency contract. The
  -- legacy variant (creator forced as authority) is also accepted
  -- for events committed before this migration, so a retry that
  -- straddles the deploy still returns its original snapshot
  -- instead of IDEMPOTENCY_KEY_REUSE.
  v_incoming_hash := md5(
    p_song_id || '|' ||
    coalesce(p_song_metadata::text, '{}') || '|' ||
    v_authority::text || '|' ||
    v_requester::text || '|' ||
    greatest(0, p_position_ms)::text || '|' ||
    p_is_playing::text || '|' ||
    coalesce(p_start_at_server_ms::text, 'null')
  );
  v_legacy_hash := md5(
    p_song_id || '|' ||
    coalesce(p_song_metadata::text, '{}') || '|' ||
    v_session.creator_id::text || '|' ||
    v_requester::text || '|' ||
    greatest(0, p_position_ms)::text || '|' ||
    p_is_playing::text || '|' ||
    coalesce(p_start_at_server_ms::text, 'null')
  );

  -- 3. Durable idempotency check before revision checks.
  select *
  into v_existing_event
  from public.session_music_events
  where session_id = p_session_id and event_id = p_event_id
  for update;

  if found then
    if v_existing_event.payload_hash is distinct from v_incoming_hash
       and v_existing_event.payload_hash is distinct from v_legacy_hash then
      return jsonb_build_object(
        'success', false,
        'code', 'IDEMPOTENCY_KEY_REUSE',
        'error', 'Event ID reused with conflicting payload'
      );
    end if;

    return jsonb_build_object(
      'success', true,
      'idempotent', true,
      'state', v_existing_event.state_snapshot
    );
  end if;

  -- 4. Current music state with row lock; strict revision check.
  select *
  into v_current
  from public.session_music_state
  where session_id = p_session_id
  for update;

  if found then
    if p_expected_revision is null or p_expected_revision is distinct from v_current.revision then
      return jsonb_build_object(
        'success', false,
        'code', 'REVISION_CONFLICT',
        'error', 'Expected revision does not match current revision',
        'currentRevision', v_current.revision,
        'expectedRevision', p_expected_revision
      );
    end if;

    v_new_revision := v_current.revision + 1;

    update public.session_music_state
    set
      event_id = p_event_id,
      revision = v_new_revision,
      song_id = p_song_id,
      song_metadata = coalesce(p_song_metadata, '{}'::jsonb),
      playback_authority_user_id = v_authority,
      last_requested_by_user_id = v_requester,
      position_ms = greatest(0, p_position_ms),
      is_playing = p_is_playing,
      start_at_server_ms = p_start_at_server_ms,
      server_timestamp = now(),
      updated_at = now()
    where session_id = p_session_id
    returning * into v_result;

  else
    if p_expected_revision is null or p_expected_revision is distinct from 0 then
      return jsonb_build_object(
        'success', false,
        'code', 'REVISION_CONFLICT',
        'error', 'Initial write requires expected revision 0',
        'currentRevision', 0,
        'expectedRevision', p_expected_revision
      );
    end if;

    v_new_revision := 1;

    insert into public.session_music_state (
      session_id,
      event_id,
      revision,
      song_id,
      song_metadata,
      playback_authority_user_id,
      last_requested_by_user_id,
      position_ms,
      is_playing,
      start_at_server_ms,
      server_timestamp,
      updated_at
    ) values (
      p_session_id,
      p_event_id,
      v_new_revision,
      p_song_id,
      coalesce(p_song_metadata, '{}'::jsonb),
      v_authority,
      v_requester,
      greatest(0, p_position_ms),
      p_is_playing,
      p_start_at_server_ms,
      now(),
      now()
    )
    returning * into v_result;
  end if;

  v_snapshot_json := jsonb_build_object(
    'sessionId', v_result.session_id,
    'eventId', v_result.event_id,
    'revision', v_result.revision,
    'songId', v_result.song_id,
    'songMetadata', v_result.song_metadata,
    'playbackAuthorityUserId', v_result.playback_authority_user_id,
    'lastRequestedByUserId', v_result.last_requested_by_user_id,
    'positionMs', v_result.position_ms,
    'isPlaying', v_result.is_playing,
    'startAtServerMs', v_result.start_at_server_ms,
    'serverTimestamp', (extract(epoch from v_result.server_timestamp) * 1000)::bigint,
    'updatedAt', to_char(v_result.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );

  -- 5. Durable idempotency record in the same transaction.
  insert into public.session_music_events (
    session_id,
    event_id,
    revision,
    payload_hash,
    state_snapshot,
    created_at
  ) values (
    p_session_id,
    p_event_id,
    v_result.revision,
    v_incoming_hash,
    v_snapshot_json,
    now()
  );

  return jsonb_build_object(
    'success', true,
    'idempotent', false,
    'state', v_snapshot_json
  );
end;
$$;

revoke execute on function public.save_music_state(uuid, uuid, integer, text, text, jsonb, uuid, uuid, integer, boolean, bigint) from public, anon, authenticated;
grant execute on function public.save_music_state(uuid, uuid, integer, text, text, jsonb, uuid, uuid, integer, boolean, bigint) to service_role;

create or replace function public.decide_route_proposal(
  p_session_id    uuid,
  p_proposal_id   text,
  p_responder_id  uuid,
  p_decision      text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_session record;
  v_proposal record;
begin
  if p_decision not in ('accepted', 'rejected') then
    return jsonb_build_object('success', false, 'code', 'INVALID_DECISION', 'error', 'Decision must be accepted or rejected');
  end if;

  -- 1. Lock parent session row and verify active status.
  select id, creator_id, partner_id, status, destination_version
  into v_session
  from public.sessions
  where id = p_session_id
  for update;

  if not found or v_session.status != 'active' then
    return jsonb_build_object('success', false, 'code', 'SESSION_NOT_ACTIVE', 'error', 'Session is not active');
  end if;

  if not (
    exists (
      select 1 from public.session_participants sp
      where sp.session_id = p_session_id and sp.user_id = p_responder_id
    )
    or v_session.creator_id = p_responder_id
    or v_session.partner_id = p_responder_id
  ) then
    return jsonb_build_object('success', false, 'code', 'UNAUTHORIZED', 'error', 'User is not a participant in this session');
  end if;

  -- 2. Proposal with row lock.
  select * into v_proposal
  from public.session_route_proposals
  where id = p_proposal_id and session_id = p_session_id
  for update;

  if not found then
    return jsonb_build_object('success', false, 'code', 'NOT_FOUND', 'error', 'Route proposal not found');
  elsif v_proposal.created_by = p_responder_id then
    return jsonb_build_object('success', false, 'code', 'SELF_DECISION', 'error', 'Proposer cannot decide on their own route proposal');
  elsif v_proposal.expires_at <= now() then
    return jsonb_build_object('success', false, 'code', 'EXPIRED', 'error', 'Route proposal has expired');
  elsif v_proposal.status != 'pending' then
    return jsonb_build_object('success', false, 'code', 'ALREADY_DECIDED', 'error', 'Route proposal is already ' || v_proposal.status);
  end if;

  -- 3. Destination version must match on acceptance.
  if p_decision = 'accepted' then
    if v_proposal.destination_version is distinct from v_session.destination_version then
      return jsonb_build_object(
        'success', false,
        'code', 'DESTINATION_OBSOLETE',
        'error', 'Route proposal is for an obsolete destination version',
        'sessionDestinationVersion', v_session.destination_version,
        'proposalDestinationVersion', v_proposal.destination_version
      );
    end if;

    update public.sessions
    set
      destination_version = v_session.destination_version + 1,
      destination_name = v_proposal.destination_name
    where id = p_session_id;
  end if;

  -- 4. Atomically update proposal status.
  update public.session_route_proposals
  set
    status = p_decision,
    responded_by = p_responder_id,
    responded_at = now()
  where id = p_proposal_id
    and session_id = p_session_id
    and status = 'pending'
  returning * into v_proposal;

  return jsonb_build_object(
    'success', true,
    'proposal', jsonb_build_object(
      'id', v_proposal.id,
      'proposalId', v_proposal.id,
      'sessionId', v_proposal.session_id,
      'createdBy', v_proposal.created_by,
      'proposerUserId', v_proposal.created_by,
      'destinationVersion', v_proposal.destination_version,
      'destinationName', v_proposal.destination_name,
      'routeSummary', v_proposal.route_summary,
      'status', v_proposal.status,
      'respondedBy', v_proposal.responded_by,
      'respondedAt', to_char(v_proposal.responded_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'expiresAt', to_char(v_proposal.expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'createdAt', to_char(v_proposal.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    )
  );
end;
$$;

revoke execute on function public.decide_route_proposal(uuid, text, uuid, text) from public, anon, authenticated;
grant execute on function public.decide_route_proposal(uuid, text, uuid, text) to service_role;

create or replace function public.update_session_destination(
  p_session_id        uuid,
  p_actor_id          uuid,
  p_destination_name  text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_session record;
begin
  if p_destination_name is null or trim(p_destination_name) = '' then
    return jsonb_build_object('success', false, 'code', 'INVALID_DESTINATION', 'error', 'Valid destinationName is required');
  end if;

  -- 1. Lock session row; verify active status and roster membership.
  select id, creator_id, partner_id, status, destination_version
  into v_session
  from public.sessions
  where id = p_session_id
  for update;

  if not found or v_session.status != 'active' then
    return jsonb_build_object('success', false, 'code', 'SESSION_NOT_ACTIVE', 'error', 'Session is not active');
  end if;

  if not (
    exists (
      select 1 from public.session_participants sp
      where sp.session_id = p_session_id and sp.user_id = p_actor_id
    )
    or v_session.creator_id = p_actor_id
    or v_session.partner_id = p_actor_id
  ) then
    return jsonb_build_object('success', false, 'code', 'UNAUTHORIZED', 'error', 'User is not a participant in this session');
  end if;

  -- 2. Atomically update destination and increment version.
  update public.sessions
  set
    destination_name = trim(p_destination_name),
    destination_version = coalesce(v_session.destination_version, 0) + 1
  where id = p_session_id
  returning destination_name, destination_version into v_session;

  return jsonb_build_object(
    'success', true,
    'destinationName', v_session.destination_name,
    'destinationVersion', v_session.destination_version
  );
end;
$$;

revoke execute on function public.update_session_destination(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.update_session_destination(uuid, uuid, text) to service_role;
