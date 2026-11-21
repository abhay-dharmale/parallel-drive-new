-- ============================================================
-- Migration: 20261121_indexes_and_optimizations.sql
-- Parallel Drive: Performance Indexes & Query Optimization
-- ============================================================

-- 1. Sessions table performance indexes
CREATE INDEX IF NOT EXISTS idx_sessions_ended_at
  ON public.sessions(ended_at);

CREATE INDEX IF NOT EXISTS idx_sessions_creator_status
  ON public.sessions(creator_id, status);

CREATE INDEX IF NOT EXISTS idx_sessions_partner_status
  ON public.sessions(partner_id, status);

CREATE INDEX IF NOT EXISTS idx_sessions_dest_version
  ON public.sessions(destination_version);

-- 2. Route proposals indexes for filtering & ordering
CREATE INDEX IF NOT EXISTS idx_route_proposals_session_created
  ON public.session_route_proposals(session_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_route_proposals_created_by
  ON public.session_route_proposals(created_by);

CREATE INDEX IF NOT EXISTS idx_route_proposals_responded_by
  ON public.session_route_proposals(responded_by);

-- 3. Music state & event indexes
CREATE INDEX IF NOT EXISTS idx_music_state_authority
  ON public.session_music_state(playback_authority_user_id);

CREATE INDEX IF NOT EXISTS idx_music_state_last_requester
  ON public.session_music_state(last_requested_by_user_id);

CREATE INDEX IF NOT EXISTS idx_music_events_created_at
  ON public.session_music_events(created_at DESC);

-- 4. Users index for fast display_name search / joins
CREATE INDEX IF NOT EXISTS idx_users_display_name
  ON public.users(display_name);
