-- 20261212_cleanup_cron.sql
-- Audit F9: session cleanup may never run in production (the Vercel
-- entrypoint exports the app only; the interval cleanup lives in the
-- non-Vercel entrypoint, and there is no Vercel cron config). Ended
-- sessions and their location rows then accumulate indefinitely.
--
-- This schedules the EXISTING public.cleanup_expired_sessions()
-- (expires waiting/active sessions, deletes ended sessions'
-- locations, purges ended sessions after their retention windows)
-- inside Postgres via pg_cron, every 5 minutes. No external
-- scheduler, no new service, no billing surface.
--
-- APPLY MANUALLY in the Supabase SQL editor (after the location
-- write policies migration). Idempotent: safe to re-run. If pg_cron
-- is not enabled on the project, enable it first under
-- Database -> Extensions -> pg_cron, then re-run this file; the DO
-- blocks below RAISE (fail the migration) instead of reporting
-- success while scheduling nothing.

create extension if not exists pg_cron;

do $$
begin
  if exists (select 1 from cron.job where jobname = 'parallel-drive-cleanup') then
    perform cron.unschedule('parallel-drive-cleanup');
  end if;
  perform cron.schedule(
    'parallel-drive-cleanup',
    '*/5 * * * *',
    'select public.cleanup_expired_sessions()'
  );
exception
  when others then
    -- Run-2 F9 residual: fail LOUDLY. The previous RAISE NOTICE let
    -- this migration "succeed" while scheduling nothing, silently
    -- recreating the exact F9 failure (cleanup never runs).
    raise exception 'pg_cron scheduling failed (%). Enable pg_cron under Database -> Extensions, then re-run this migration.', sqlerrm;
end $$;

-- Verify the job actually exists; a schedule call that returned
-- without a job row is a failure, not a success.
do $$
begin
  if not exists (select 1 from cron.job where jobname = 'parallel-drive-cleanup') then
    raise exception 'parallel-drive-cleanup cron job missing after scheduling. Check pg_cron under Database -> Extensions and re-run.';
  end if;
end $$;

-- KNOWN GAP (flagged, not fixed here): cleanup_expired_sessions()
-- purges sessions/locations but never auth.users / public.users —
-- anonymous users and display names accumulate indefinitely.
-- Deleting auth users touches the auth schema and needs a
-- deliberate owner decision (retention window, cascade behaviour)
-- before any migration attempts it.
