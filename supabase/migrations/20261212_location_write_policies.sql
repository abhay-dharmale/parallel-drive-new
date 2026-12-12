-- Location write/read policies (2026-12-12 security audit, F3 + F9)
--
-- F3: session_locations INSERT/UPDATE checked identity only
-- (auth.uid() = user_id). A background location task that outlived
-- the drive could therefore keep writing GPS after the session
-- ended, resurrecting rows deleted at end — readable by the
-- ex-partner until cleanup. Writes now additionally require the
-- writer to be a participant of a LIVE session (waiting inside the
-- 2h join window, or active with no expiry timestamp passed),
-- coordinates in range, and updated_at near server time (the client
-- clock no longer controls freshness unboundedly).
--
-- F9: SELECT policies had no status check, so ex-participants kept
-- read access to the session row, location rows, and the realtime
-- channel until purge. Reads now require a live session too.
-- NOTE: with the sessions SELECT policy gated on live status, the
-- postgres_changes UPDATE that flips status to 'ended' is filtered
-- out for clients; session-end still propagates via the
-- session_decision broadcast and the 20s heartbeat (both already
-- existed as backstops). The app works before and after this
-- migration; apply it when ready.
--
-- Idempotent: safe to run more than once.

-- ─── Live-session membership predicate ───────────────────────────────
-- SECURITY DEFINER so policy checks do not recurse through the
-- sessions table's own RLS. Only ever answers for the CALLER:
-- p_user_id must equal auth.uid(), so it cannot probe other users'
-- memberships. Returns a bare boolean, nothing else.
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
      and (s.creator_id = p_user_id or s.partner_id = p_user_id)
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

-- ─── session_locations: writes require live membership ───────────────
drop policy if exists "locations_insert_own" on public.session_locations;
drop policy if exists "locations_insert_live_member" on public.session_locations;
create policy "locations_insert_live_member"
  on public.session_locations for insert
  to authenticated
  with check (
    auth.uid() = user_id
    and latitude between -90 and 90
    and longitude between -180 and 180
    and updated_at > now() - interval '10 minutes'
    and updated_at < now() + interval '5 minutes'
    and public.is_live_session_member(session_id, user_id)
  );

drop policy if exists "locations_update_own" on public.session_locations;
drop policy if exists "locations_update_live_member" on public.session_locations;
create policy "locations_update_live_member"
  on public.session_locations for update
  to authenticated
  using (
    auth.uid() = user_id
    and public.is_live_session_member(session_id, user_id)
  )
  with check (
    auth.uid() = user_id
    and latitude between -90 and 90
    and longitude between -180 and 180
    and updated_at > now() - interval '10 minutes'
    and updated_at < now() + interval '5 minutes'
    and public.is_live_session_member(session_id, user_id)
  );

-- ─── session_locations: reads require live membership (F9) ───────────
drop policy if exists "locations_select_participant" on public.session_locations;
drop policy if exists "locations_select_live_participant" on public.session_locations;
create policy "locations_select_live_participant"
  on public.session_locations for select
  to authenticated
  using (public.is_live_session_member(session_id, auth.uid()));

-- ─── sessions: reads require live status (F9) ────────────────────────
drop policy if exists "sessions_select_participant" on public.sessions;
drop policy if exists "sessions_select_live_participant" on public.sessions;
create policy "sessions_select_live_participant"
  on public.sessions for select
  to authenticated
  using (
    (auth.uid() = creator_id or auth.uid() = partner_id)
    and (
      (status = 'waiting' and created_at > now() - interval '2 hours')
      or (
        status = 'active'
        and (lease_expires_at is null or lease_expires_at > now())
        and (max_expires_at is null or max_expires_at > now())
        and (scheduled_end_at is null or scheduled_end_at > now())
      )
    )
  );

-- ─── realtime.messages: channel access ends with the session (F9) ────
-- Same participant restriction as 20261203, plus live status: an
-- ex-participant can no longer receive or broadcast on session:<uuid>
-- after the drive ends/expires.
drop policy if exists "session participants can receive" on realtime.messages;
create policy "session participants can receive"
on realtime.messages
for select
to authenticated
using (
  realtime.topic() like 'session:%'
  and public.is_live_session_member(
    (split_part(realtime.topic(), ':', 2))::uuid,
    auth.uid()
  )
);

drop policy if exists "session participants can broadcast" on realtime.messages;
create policy "session participants can broadcast"
on realtime.messages
for insert
to authenticated
with check (
  realtime.topic() like 'session:%'
  and public.is_live_session_member(
    (split_part(realtime.topic(), ':', 2))::uuid,
    auth.uid()
  )
);
