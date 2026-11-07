-- ============================================================
-- Parallel Drive V5 — Session Lifecycle and Auto-Cleanup Migration
-- Version: 5.2 (Production Review)
-- Run this in your Supabase SQL editor:
-- https://supabase.com/dashboard/project/igrcvzqazmxmdgabgirz/sql/new
-- ============================================================

-- ─── 1. Schema Extensions on public.sessions ─────────────────
ALTER TABLE public.sessions
  ADD COLUMN IF NOT EXISTS activated_at timestamptz,
  ADD COLUMN IF NOT EXISTS lease_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS max_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS scheduled_end_at timestamptz,
  ADD COLUMN IF NOT EXISTS checkin_id text,
  ADD COLUMN IF NOT EXISTS creator_last_seen_at timestamptz DEFAULT now(),
  ADD COLUMN IF NOT EXISTS partner_last_seen_at timestamptz,
  ADD COLUMN IF NOT EXISTS ended_at timestamptz,
  ADD COLUMN IF NOT EXISTS termination_reason text;

-- ─── 2. Indexes for Lifecycle Checks and Fast Cleanup ─────────
CREATE INDEX IF NOT EXISTS idx_sessions_status_lease ON public.sessions(status, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_sessions_created_status ON public.sessions(created_at, status);
CREATE INDEX IF NOT EXISTS idx_sessions_status_max ON public.sessions(status, max_expires_at);
CREATE INDEX IF NOT EXISTS idx_sessions_status_ended ON public.sessions(status, ended_at);

-- ─── 3. Existing Session Backfill & Immediate Sanitization ───
-- A. Expire stale waiting sessions older than 30 minutes
UPDATE public.sessions
SET status = 'ended',
    ended_at = now(),
    termination_reason = 'waiting_timeout'
WHERE status = 'waiting'
  AND created_at < now() - INTERVAL '30 minutes';

-- B. Handle active sessions:
-- B1. If older than 24 hours, terminate immediately (24h hard limit)
UPDATE public.sessions
SET status = 'ended',
    ended_at = now(),
    termination_reason = 'max_duration_reached'
WHERE status = 'active'
  AND created_at < now() - INTERVAL '24 hours';

-- B2. For active sessions created within the last 24h, backfill lifecycle timestamps
UPDATE public.sessions
SET activated_at         = COALESCE(activated_at, created_at),
    lease_expires_at     = COALESCE(lease_expires_at, LEAST(now() + INTERVAL '6 hours', created_at + INTERVAL '24 hours')),
    max_expires_at       = COALESCE(max_expires_at, created_at + INTERVAL '24 hours'),
    creator_last_seen_at = COALESCE(creator_last_seen_at, now()),
    partner_last_seen_at = COALESCE(partner_last_seen_at, now())
WHERE status = 'active';

-- C. For existing historical ended sessions:
-- Backfill ended_at = now() so existing ended rows are guaranteed a 2-hour tombstone window
-- before being purged, preventing immediate deletion during the very first cleanup run.
UPDATE public.sessions
SET ended_at = now()
WHERE status = 'ended'
  AND ended_at IS NULL;

-- ─── 4. Stored Procedure: Automated Cleanup & Privacy Purge ───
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
  -- 1. Expire waiting sessions older than 30 minutes
  WITH exp_waiting AS (
    UPDATE public.sessions
    SET status = 'ended',
        ended_at = now(),
        termination_reason = 'waiting_timeout'
    WHERE status = 'waiting'
      AND created_at < now() - INTERVAL '30 minutes'
    RETURNING id
  )
  SELECT count(*) INTO v_waiting_expired FROM exp_waiting;

  -- 2. Expire active sessions:
  -- Priority 1: 24-hour absolute ceiling (hard limit, cannot be extended)
  -- Priority 2: Early scheduled termination
  -- Priority 3: 6-hour renewable lease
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
        -- 24h absolute hard limit:
        (max_expires_at IS NOT NULL AND max_expires_at <= now())
        OR (activated_at IS NOT NULL AND activated_at <= now() - INTERVAL '24 hours')
        OR (created_at <= now() - INTERVAL '24 hours')

        -- Early scheduled end:
        OR (scheduled_end_at IS NOT NULL AND scheduled_end_at <= now())

        -- 6-hour renewable lease:
        OR (lease_expires_at IS NOT NULL AND lease_expires_at <= now())
        -- Fallback: If lease_expires_at is NULL, expire after 6 hours from activation/creation
        OR (lease_expires_at IS NULL AND COALESCE(activated_at, created_at) <= now() - INTERVAL '6 hours')
      )
    RETURNING id
  )
  SELECT count(*) INTO v_lease_expired FROM exp_active;

  -- 3. Delete session_locations for ALL ended sessions immediately (privacy first)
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

  -- 5. Exact Tombstone Retention: Purge ended sessions older than 2 hours
  -- (Gives offline clients up to 2 hours to reconcile session termination on reconnect)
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

  RETURN jsonb_build_object(
    'waiting_expired', v_waiting_expired,
    'lease_expired', v_lease_expired,
    'locations_deleted', v_loc_deleted,
    'tombstones_purged', v_purged,
    'timestamp', now()
  );
END;
$$;

-- ─── 5. Strict Function Permissions (Security Hardening) ─────
REVOKE ALL ON FUNCTION public.cleanup_expired_sessions() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cleanup_expired_sessions() FROM anon;
REVOKE ALL ON FUNCTION public.cleanup_expired_sessions() FROM authenticated;

GRANT EXECUTE ON FUNCTION public.cleanup_expired_sessions() TO service_role;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_sessions() TO postgres;

-- ─── 6. Automated Execution: Supabase pg_cron Setup ───────────
-- Enables the pg_cron extension (standard syntax in Supabase).
CREATE EXTENSION IF NOT EXISTS pg_cron;

-- Unschedule any pre-existing job to guarantee idempotency on rerun
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT jobid FROM cron.job WHERE jobname = 'parallel-drive-session-cleanup-1m' LOOP
    PERFORM cron.unschedule(r.jobid);
  END LOOP;
END;
$$;

-- Register the cron job to run every minute (failures are unmasked and visible)
SELECT cron.schedule(
  'parallel-drive-session-cleanup-1m',
  '* * * * *',
  'SELECT public.cleanup_expired_sessions();'
);
