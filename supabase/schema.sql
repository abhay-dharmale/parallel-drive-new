-- ============================================================
-- Parallel Drive — Supabase Schema
-- Run this in your Supabase SQL editor (Dashboard > SQL Editor)
-- ============================================================

-- ─── Extensions ─────────────────────────────────────────────
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ─── Users (linked to Supabase Auth) ────────────────────────
-- id = auth.uid() — no separate UUID generation needed
CREATE TABLE IF NOT EXISTS public.users (
  id           uuid        PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  display_name text        NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 30),
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- ─── Sessions ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.sessions (
  id                   uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  code                 text        UNIQUE NOT NULL,
  creator_id           uuid        NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  partner_id           uuid        REFERENCES public.users(id) ON DELETE SET NULL,
  status               text        NOT NULL DEFAULT 'waiting'
                                   CHECK (status IN ('waiting', 'active', 'ended')),
  activated_at         timestamptz,
  lease_expires_at     timestamptz,
  max_expires_at       timestamptz,
  scheduled_end_at     timestamptz,
  checkin_id           text,
  creator_last_seen_at timestamptz DEFAULT now(),
  partner_last_seen_at timestamptz,
  ended_at             timestamptz,
  termination_reason   text,
  destination_version  bigint      NOT NULL DEFAULT 0,
  destination_name     text,
  destination_lat      float8,
  destination_lng      float8,
  created_at           timestamptz NOT NULL DEFAULT now()
);

-- ─── Session Locations (ephemeral, privacy-first) ────────────
-- One row per user per session (UNIQUE constraint supports upsert)
-- Deleted on session end + pg_cron cleanup of rows > 10 min old
CREATE TABLE IF NOT EXISTS public.session_locations (
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid        NOT NULL REFERENCES public.sessions(id) ON DELETE CASCADE,
  user_id    uuid        NOT NULL REFERENCES public.users(id)    ON DELETE CASCADE,
  latitude   float8      NOT NULL,
  longitude  float8      NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (session_id, user_id)
);

-- ─── Indexes ─────────────────────────────────────────────────
CREATE INDEX IF NOT EXISTS idx_sessions_code          ON public.sessions(code);
CREATE INDEX IF NOT EXISTS idx_sessions_creator       ON public.sessions(creator_id);
CREATE INDEX IF NOT EXISTS idx_sessions_partner       ON public.sessions(partner_id);
CREATE INDEX IF NOT EXISTS idx_sessions_status_lease  ON public.sessions(status, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_sessions_created_status ON public.sessions(created_at, status);
CREATE INDEX IF NOT EXISTS idx_locations_session      ON public.session_locations(session_id);
CREATE INDEX IF NOT EXISTS idx_locations_updated   ON public.session_locations(updated_at);

-- ─── Enable Row Level Security ───────────────────────────────
ALTER TABLE public.users             ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sessions          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.session_locations ENABLE ROW LEVEL SECURITY;

-- ─── RLS: users ──────────────────────────────────────────────
CREATE POLICY "users_select_own"
  ON public.users FOR SELECT
  USING (auth.uid() = id);

CREATE POLICY "users_insert_own"
  ON public.users FOR INSERT
  WITH CHECK (auth.uid() = id);

CREATE POLICY "users_update_own"
  ON public.users FOR UPDATE
  USING (auth.uid() = id);

-- Allow reading partner's display name when in same session
CREATE POLICY "users_select_partner"
  ON public.users FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.sessions s
      WHERE (s.creator_id = auth.uid() OR s.partner_id = auth.uid())
        AND (s.creator_id = users.id    OR s.partner_id = users.id)
        AND s.status IN ('waiting', 'active')
    )
  );

-- ─── RLS: sessions ───────────────────────────────────────────
-- Direct client reads own sessions (for Realtime postgres_changes)
CREATE POLICY "sessions_select_participant"
  ON public.sessions FOR SELECT
  USING (auth.uid() = creator_id OR auth.uid() = partner_id);

-- NOTE: INSERT and UPDATE on sessions are done by backend with service key.
-- No client-side insert policy needed.

-- ─── RLS: session_locations ──────────────────────────────────
CREATE POLICY "locations_insert_own"
  ON public.session_locations FOR INSERT
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY "locations_update_own"
  ON public.session_locations FOR UPDATE
  USING (auth.uid() = user_id);

-- Read = must be a participant of that session
CREATE POLICY "locations_select_participant"
  ON public.session_locations FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.sessions s
      WHERE s.id = session_id
        AND (s.creator_id = auth.uid() OR s.partner_id = auth.uid())
    )
  );

-- ─── Privacy: Auto-cleanup stale locations ───────────────────
CREATE OR REPLACE FUNCTION public.cleanup_old_locations()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
BEGIN
  DELETE FROM public.session_locations
  WHERE updated_at < now() - INTERVAL '10 minutes';
END;
$$;

-- ─── Lifecycle & Privacy: Auto-cleanup expired sessions and stale locations ───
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
  -- 1. Expire waiting sessions older than 2 hours
  WITH exp_waiting AS (
    UPDATE public.sessions
    SET status = 'ended',
        termination_reason = 'waiting_timeout'
    WHERE status = 'waiting'
      AND created_at < now() - INTERVAL '2 hours'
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

-- ─── pg_cron job (run in Supabase dashboard after enabling pg_cron) ──────────
-- SELECT cron.schedule(
--   'cleanup-expired-sessions-every-5m',
--   '*/5 * * * *',
--   'SELECT public.cleanup_expired_sessions()'
-- );

-- ─── Realtime: Enable postgres_changes on sessions ───────────
-- In Supabase Dashboard > Database > Replication:
-- Enable replication for: public.sessions, public.session_locations
-- (Required for postgres_changes subscriptions in the app)

-- ─── Realtime publication (postgres_changes ONLY) ────────────
-- Adding tables to this publication enables postgres_changes events.
-- It does NOT authorize Broadcast channels — that requires RLS
-- policies on realtime.messages, which live in
-- supabase/migrations/20261203_security_hardening.sql. (This comment
-- previously claimed the statements below enabled channel
-- authorization; they never did, and broadcast channels were open to
-- any authenticated user who knew a session UUID.)
ALTER PUBLICATION supabase_realtime ADD TABLE public.sessions;
ALTER PUBLICATION supabase_realtime ADD TABLE public.session_locations;
