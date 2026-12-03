-- Security hardening (2026-12-03 audit)
--
-- 1) REALTIME AUTHORIZATION — the big one. Session channels
--    (`session:<uuid>`) carry raw GPS location broadcasts, music
--    commands, vibes and session-end decisions. Without policies on
--    realtime.messages, ANY authenticated (incl. anonymous) user who
--    learns a session UUID can subscribe to that channel and read both
--    drivers' live GPS, or inject forged partner locations / a forged
--    session-end. These policies restrict receiving AND broadcasting on
--    session:* topics to the session's two participants. The app joins
--    these channels with `private: true` from this release on.
--
--    NOTE: run this migration BEFORE using the app build that ships
--    private channels — a private channel with no policy admits nobody.
--
-- 2) Cleanup functions: pin search_path and stop exposing EXECUTE to
--    every anonymous user via PostgREST (the backend's cleanup service
--    calls them with the service key, and pg_cron runs as its owner —
--    neither is affected).

-- ─── 1) Realtime authorization ───────────────────────────────────────────────

alter table realtime.messages enable row level security;

drop policy if exists "session participants can receive" on realtime.messages;
create policy "session participants can receive"
on realtime.messages
for select
to authenticated
using (
  realtime.topic() like 'session:%'
  and exists (
    select 1
    from public.sessions s
    where s.id = (split_part(realtime.topic(), ':', 2))::uuid
      and (s.creator_id = auth.uid() or s.partner_id = auth.uid())
  )
);

drop policy if exists "session participants can broadcast" on realtime.messages;
create policy "session participants can broadcast"
on realtime.messages
for insert
to authenticated
with check (
  realtime.topic() like 'session:%'
  and exists (
    select 1
    from public.sessions s
    where s.id = (split_part(realtime.topic(), ':', 2))::uuid
      and (s.creator_id = auth.uid() or s.partner_id = auth.uid())
  )
);

-- ─── 2) Cleanup function hardening ───────────────────────────────────────────

alter function public.cleanup_expired_sessions() set search_path = public, pg_temp;
revoke execute on function public.cleanup_expired_sessions() from public, anon, authenticated;
grant execute on function public.cleanup_expired_sessions() to service_role;

alter function public.cleanup_old_locations() set search_path = public, pg_temp;
revoke execute on function public.cleanup_old_locations() from public, anon, authenticated;
grant execute on function public.cleanup_old_locations() to service_role;
