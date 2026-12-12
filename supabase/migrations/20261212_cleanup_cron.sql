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
-- block below reports that instead of failing silently.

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
    raise notice 'pg_cron scheduling failed (%). Enable pg_cron under Database -> Extensions, then re-run this migration.', sqlerrm;
end $$;
