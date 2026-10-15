-- ============================================================
-- Parallel Drive V5 — Session Lifecycle and Auto-Cleanup Migration
-- Run this in your Supabase SQL editor (Dashboard > SQL Editor)
-- ============================================================

-- 1. Add lifecycle columns to public.sessions
ALTER TABLE public.sessions
  ADD COLUMN IF NOT EXISTS activated_at timestamptz,
  ADD COLUMN IF NOT EXISTS lease_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS max_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS scheduled_end_at timestamptz,
  ADD COLUMN IF NOT EXISTS checkin_id text,
  ADD COLUMN IF NOT EXISTS creator_last_seen_at timestamptz DEFAULT now(),
  ADD COLUMN IF NOT EXISTS partner_last_seen_at timestamptz,
  ADD COLUMN IF NOT EXISTS termination_reason text;

-- 2. Indexes for efficient lifecycle checks and cleanup
CREATE INDEX IF NOT EXISTS idx_sessions_status_lease ON public.sessions(status, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_sessions_created_status ON public.sessions(created_at, status);
CREATE INDEX IF NOT EXISTS idx_sessions_status_max ON public.sessions(status, max_expires_at);

-- 3. Stored procedure: Server-side cleanup of expired sessions and stale locations
CREATE OR REPLACE FUNCTION public.cleanup_expired_sessions()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_waiting_expired int := 0;
  v_lease_expired int := 0;
  v_purged int := 0;
  v_loc_deleted int := 0;
BEGIN
  -- 1. Expire waiting sessions older than 30 minutes
  WITH exp_waiting AS (
    UPDATE public.sessions
    SET status = 'ended',
        termination_reason = 'waiting_timeout'
    WHERE status = 'waiting'
      AND created_at < now() - INTERVAL '30 minutes'
    RETURNING id
  )
  SELECT count(*) INTO v_waiting_expired FROM exp_waiting;

  -- 2. Expire active sessions whose lease_expires_at, max_expires_at, or scheduled_end_at has passed
  WITH exp_active AS (
    UPDATE public.sessions
    SET status = 'ended',
        termination_reason = CASE
          WHEN max_expires_at IS NOT NULL AND max_expires_at <= now() THEN 'max_duration_reached'
          WHEN scheduled_end_at IS NOT NULL AND scheduled_end_at <= now() THEN 'scheduled_end'
          ELSE 'lease_expired'
        END
    WHERE status = 'active'
      AND (
        (lease_expires_at IS NOT NULL AND lease_expires_at <= now())
        OR (max_expires_at IS NOT NULL AND max_expires_at <= now())
        OR (scheduled_end_at IS NOT NULL AND scheduled_end_at <= now())
      )
    RETURNING id
  )
  SELECT count(*) INTO v_lease_expired FROM exp_active;

  -- 3. Delete session_locations for all ended sessions immediately (privacy first)
  WITH del_locs AS (
    DELETE FROM public.session_locations
    WHERE session_id IN (
      SELECT id FROM public.sessions WHERE status = 'ended'
    )
    RETURNING id
  )
  SELECT count(*) INTO v_loc_deleted FROM del_locs;

  -- 4. Purge stale locations (> 10 min without updates)
  DELETE FROM public.session_locations
  WHERE updated_at < now() - INTERVAL '10 minutes';

  -- 5. Purge ended sessions older than 24-hour retention window (tombstone retention)
  WITH purged AS (
    DELETE FROM public.sessions
    WHERE status = 'ended'
      AND (
        (lease_expires_at IS NOT NULL AND lease_expires_at < now() - INTERVAL '24 hours')
        OR (created_at < now() - INTERVAL '48 hours')
      )
    RETURNING id
  )
  SELECT count(*) INTO v_purged FROM purged;

  RETURN jsonb_build_object(
    'waiting_expired', v_waiting_expired,
    'lease_expired', v_lease_expired,
    'locations_cleaned', v_loc_deleted,
    'sessions_purged', v_purged,
    'timestamp', now()
  );
END;
$$;

-- 4. Enable pg_cron job for automated scheduled execution every 5 minutes
-- (Requires pg_cron extension in Supabase Dashboard > Database > Extensions)
-- SELECT cron.schedule(
--   'cleanup-expired-sessions-every-5m',
--   '*/5 * * * *',
--   'SELECT public.cleanup_expired_sessions()'
-- );
