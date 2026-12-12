-- 20261212_cleanup_function_fix.sql
-- Consolidates cleanup_expired_sessions() after 20261202_waiting_window_2h.sql
-- accidentally reverted v5_lifecycle_migration.sql's ended_at backfill,
-- 24h activated_at/created_at hard-limit fallback, 6h null-lease fallback,
-- and 2-hour tombstone retention.
--
-- Safe & idempotent: can be applied on top of any migration state.

ALTER TABLE public.sessions
  ADD COLUMN IF NOT EXISTS ended_at timestamptz;

CREATE OR REPLACE FUNCTION public.cleanup_expired_sessions()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_waiting_expired int := 0;
  v_lease_expired int := 0;
  v_loc_deleted int := 0;
  v_purged int := 0;
BEGIN
  -- 1. Expire waiting sessions older than 2 hours
  WITH exp_waiting AS (
    UPDATE public.sessions
    SET status = 'ended',
        ended_at = now(),
        termination_reason = 'waiting_timeout'
    WHERE status = 'waiting'
      AND created_at < now() - INTERVAL '2 hours'
    RETURNING id
  )
  SELECT count(*) INTO v_waiting_expired FROM exp_waiting;

  -- 2. Expire active sessions (24h hard ceiling, scheduled_end, or 6h lease)
  WITH exp_active AS (
    UPDATE public.sessions
    SET status = 'ended',
        ended_at = now(),
        termination_reason = CASE
          WHEN (max_expires_at IS NOT NULL AND max_expires_at <= now())
            OR (activated_at IS NOT NULL AND activated_at <= now() - INTERVAL '24 hours')
            OR (created_at <= now() - INTERVAL '24 hours') THEN 'max_duration_reached'
          WHEN scheduled_end_at IS NOT NULL AND scheduled_end_at <= now() THEN 'scheduled_end'
          ELSE 'lease_expired'
        END
    WHERE status = 'active'
      AND (
        (max_expires_at IS NOT NULL AND max_expires_at <= now())
        OR (activated_at IS NOT NULL AND activated_at <= now() - INTERVAL '24 hours')
        OR (created_at <= now() - INTERVAL '24 hours')
        OR (scheduled_end_at IS NOT NULL AND scheduled_end_at <= now())
        OR (lease_expires_at IS NOT NULL AND lease_expires_at <= now())
        OR (lease_expires_at IS NULL AND COALESCE(activated_at, created_at) <= now() - INTERVAL '6 hours')
      )
    RETURNING id
  )
  SELECT count(*) INTO v_lease_expired FROM exp_active;

  -- 3. Delete session_locations for all ended sessions immediately
  WITH del_locs AS (
    DELETE FROM public.session_locations
    WHERE session_id IN (
      SELECT id FROM public.sessions WHERE status = 'ended'
    )
    RETURNING id
  )
  SELECT count(*) INTO v_loc_deleted FROM del_locs;

  -- 4. Purge stale locations (> 10 min without GPS ping)
  DELETE FROM public.session_locations
  WHERE updated_at < now() - INTERVAL '10 minutes';

  -- 5. Purge ended session tombstones older than 2 hours
  WITH purged AS (
    DELETE FROM public.sessions
    WHERE status = 'ended'
      AND (
        (ended_at IS NOT NULL AND ended_at < now() - INTERVAL '2 hours')
        OR (ended_at IS NULL AND created_at < now() - INTERVAL '2 hours')
      )
    RETURNING id
  )
  SELECT count(*) INTO v_purged FROM purged;

  -- 6. Clean up expired route proposals if that table/function is installed
  IF to_regprocedure('public.cleanup_expired_route_proposals()') IS NOT NULL THEN
    PERFORM public.cleanup_expired_route_proposals();
  END IF;

  RETURN jsonb_build_object(
    'waiting_expired', v_waiting_expired,
    'lease_expired', v_lease_expired,
    'locations_deleted', v_loc_deleted,
    'tombstones_purged', v_purged,
    'timestamp', now()
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.cleanup_expired_sessions() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_sessions() TO service_role;

-- Remove duplicate 1-minute v5 cron job if pg_cron is enabled (20261212_cleanup_cron.sql owns 'parallel-drive-cleanup')
DO $$
BEGIN
  IF to_regclass('cron.job') IS NOT NULL THEN
    IF exists (SELECT 1 FROM cron.job WHERE jobname = 'parallel-drive-session-cleanup-1m') THEN
      PERFORM cron.unschedule('parallel-drive-session-cleanup-1m');
    END IF;
  END IF;
END $$;
