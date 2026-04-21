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
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  code       text        UNIQUE NOT NULL,
  creator_id uuid        NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  partner_id uuid        REFERENCES public.users(id) ON DELETE SET NULL,
  status     text        NOT NULL DEFAULT 'waiting'
                         CHECK (status IN ('waiting', 'active', 'ended')),
  created_at timestamptz NOT NULL DEFAULT now()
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
CREATE INDEX IF NOT EXISTS idx_sessions_code       ON public.sessions(code);
CREATE INDEX IF NOT EXISTS idx_sessions_creator    ON public.sessions(creator_id);
CREATE INDEX IF NOT EXISTS idx_sessions_partner    ON public.sessions(partner_id);
CREATE INDEX IF NOT EXISTS idx_locations_session   ON public.session_locations(session_id);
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

-- ─── pg_cron job (run in Supabase dashboard after enabling pg_cron) ──────────
-- SELECT cron.schedule(
--   'cleanup-stale-locations',
--   '*/10 * * * *',
--   'SELECT public.cleanup_old_locations()'
-- );

-- ─── Realtime: Enable postgres_changes on sessions ───────────
-- In Supabase Dashboard > Database > Replication:
-- Enable replication for: public.sessions, public.session_locations
-- (Required for postgres_changes subscriptions in the app)

-- ─── Realtime Channel Authorization (Supabase Realtime v2) ───
-- Enables RLS-based auth for Broadcast channels.
-- Run this after enabling "Realtime" in your Supabase project settings.
ALTER PUBLICATION supabase_realtime ADD TABLE public.sessions;
ALTER PUBLICATION supabase_realtime ADD TABLE public.session_locations;
