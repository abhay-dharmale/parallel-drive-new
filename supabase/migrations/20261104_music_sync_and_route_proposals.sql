-- ============================================================
-- Migration: 20261104_music_sync_and_route_proposals.sql
-- Parallel Drive: Music Synchronization V2 & Route Proposal Persistence
-- DO NOT EXECUTE AUTOMATICALLY AGAINST PRODUCTION.
-- The user will review and execute in Supabase SQL editor.
-- ============================================================

-- ─── 1. Session Music State (Authoritative Snapshot) ─────────
-- Stores authoritative playback state per session to support
-- seamless state recovery upon reconnection and clock synchronization.
CREATE TABLE IF NOT EXISTS public.session_music_state (
  session_id                  uuid PRIMARY KEY REFERENCES public.sessions(id) ON DELETE CASCADE,
  event_id                    text NOT NULL,
  revision                    integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  song_id                     text NOT NULL,
  song_metadata               jsonb NOT NULL DEFAULT '{}'::jsonb,
  playback_authority_user_id  uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  last_requested_by_user_id   uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  position_ms                 integer NOT NULL DEFAULT 0 CHECK (position_ms >= 0),
  is_playing                  boolean NOT NULL DEFAULT false,
  start_at_server_ms          bigint,
  server_timestamp            timestamptz NOT NULL DEFAULT now(),
  updated_at                  timestamptz NOT NULL DEFAULT now()
);

-- Idempotent column additions for existing installations
ALTER TABLE public.session_music_state ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 1;
ALTER TABLE public.session_music_state ADD COLUMN IF NOT EXISTS last_requested_by_user_id uuid REFERENCES public.users(id) ON DELETE CASCADE;

-- Index for quick lookup by session
CREATE INDEX IF NOT EXISTS idx_music_state_session ON public.session_music_state(session_id);

-- Enable RLS
ALTER TABLE public.session_music_state ENABLE ROW LEVEL SECURITY;

-- Participants of the session can read the authoritative music state
DROP POLICY IF EXISTS "music_state_select_participant" ON public.session_music_state;
CREATE POLICY "music_state_select_participant"
  ON public.session_music_state FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.sessions s
      WHERE s.id = session_id
        AND (s.creator_id = auth.uid() OR s.partner_id = auth.uid())
        AND s.status IN ('waiting', 'active')
    )
  );

-- Session participants can insert initial playback state
DROP POLICY IF EXISTS "music_state_insert_participant" ON public.session_music_state;
CREATE POLICY "music_state_insert_participant"
  ON public.session_music_state FOR INSERT
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.sessions s
      WHERE s.id = session_id
        AND (s.creator_id = auth.uid() OR s.partner_id = auth.uid())
        AND s.status IN ('waiting', 'active')
    )
  );

-- Backend service role and participants can update state
DROP POLICY IF EXISTS "music_state_update_participant" ON public.session_music_state;
CREATE POLICY "music_state_update_participant"
  ON public.session_music_state FOR UPDATE
  USING (
    EXISTS (
      SELECT 1 FROM public.sessions s
      WHERE s.id = session_id
        AND (s.creator_id = auth.uid() OR s.partner_id = auth.uid())
        AND s.status IN ('waiting', 'active')
    )
  );

-- ─── Atomic Music State Persistence Function ─────────────────
CREATE OR REPLACE FUNCTION public.save_music_state(
  p_session_id                  uuid,
  p_actor_id                    uuid,
  p_expected_revision           integer,
  p_event_id                    text,
  p_song_id                     text,
  p_song_metadata               jsonb,
  p_playback_authority_user_id  uuid,
  p_last_requested_by_user_id   uuid,
  p_position_ms                 integer,
  p_is_playing                  boolean,
  p_start_at_server_ms          bigint
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_session record;
  v_current record;
  v_new_revision integer;
  v_result record;
BEGIN
  -- 1. Validate session and participant
  SELECT id, creator_id, partner_id, status
  INTO v_session
  FROM public.sessions
  WHERE id = p_session_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Session not found' USING ERRCODE = 'P0002';
  END IF;

  IF v_session.status = 'ended' THEN
    RAISE EXCEPTION 'Session is ended' USING ERRCODE = 'P0003';
  END IF;

  IF v_session.creator_id != p_actor_id AND (v_session.partner_id IS NULL OR v_session.partner_id != p_actor_id) THEN
    RAISE EXCEPTION 'User is not a participant in this session' USING ERRCODE = '42501';
  END IF;

  -- 2. Fetch current music state with row lock
  SELECT *
  INTO v_current
  FROM public.session_music_state
  WHERE session_id = p_session_id
  FOR UPDATE;

  IF FOUND THEN
    -- Concurrency check: if expected revision provided and > 0, must match current revision
    IF p_expected_revision IS NOT NULL AND p_expected_revision > 0 AND v_current.revision != p_expected_revision THEN
      RETURN jsonb_build_object(
        'success', false,
        'code', 'REVISION_CONFLICT',
        'currentRevision', v_current.revision,
        'expectedRevision', p_expected_revision
      );
    END IF;

    v_new_revision := v_current.revision + 1;

    UPDATE public.session_music_state
    SET
      event_id = p_event_id,
      revision = v_new_revision,
      song_id = p_song_id,
      song_metadata = COALESCE(p_song_metadata, '{}'::jsonb),
      playback_authority_user_id = v_session.creator_id, -- Host is ALWAYS authoritative
      last_requested_by_user_id = p_last_requested_by_user_id,
      position_ms = GREATEST(0, p_position_ms),
      is_playing = p_is_playing,
      start_at_server_ms = p_start_at_server_ms,
      server_timestamp = now(),
      updated_at = now()
    WHERE session_id = p_session_id
    RETURNING * INTO v_result;
  ELSE
    v_new_revision := 1;

    INSERT INTO public.session_music_state (
      session_id,
      event_id,
      revision,
      song_id,
      song_metadata,
      playback_authority_user_id,
      last_requested_by_user_id,
      position_ms,
      is_playing,
      start_at_server_ms,
      server_timestamp,
      updated_at
    ) VALUES (
      p_session_id,
      p_event_id,
      v_new_revision,
      p_song_id,
      COALESCE(p_song_metadata, '{}'::jsonb),
      v_session.creator_id, -- Host is ALWAYS authoritative
      p_last_requested_by_user_id,
      GREATEST(0, p_position_ms),
      p_is_playing,
      p_start_at_server_ms,
      now(),
      now()
    )
    RETURNING * INTO v_result;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'state', jsonb_build_object(
      'sessionId', v_result.session_id,
      'eventId', v_result.event_id,
      'revision', v_result.revision,
      'songId', v_result.song_id,
      'songMetadata', v_result.song_metadata,
      'playbackAuthorityUserId', v_result.playback_authority_user_id,
      'lastRequestedByUserId', v_result.last_requested_by_user_id,
      'positionMs', v_result.position_ms,
      'isPlaying', v_result.is_playing,
      'startAtServerMs', v_result.start_at_server_ms,
      'serverTimestamp', (EXTRACT(EPOCH FROM v_result.server_timestamp) * 1000)::bigint,
      'updatedAt', to_char(v_result.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    )
  );
END;
$$;


-- ─── 2. Session Route Proposals (Privacy-Preserving) ─────────
-- Persists alternative route change proposals and partner decisions.
-- CRITICAL PRIVACY: Never stores raw GPS coordinates or full origin route geometries.
CREATE TABLE IF NOT EXISTS public.session_route_proposals (
  id                    text PRIMARY KEY, -- proposalId e.g. "prop-1234..."
  session_id            uuid NOT NULL REFERENCES public.sessions(id) ON DELETE CASCADE,
  created_by            uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  destination_version   bigint NOT NULL DEFAULT 0,
  destination_name      text NOT NULL,
  route_summary         jsonb NOT NULL DEFAULT '{}'::jsonb, -- distanceMeters, durationSeconds, deltaDistanceMeters, deltaDurationSeconds
  status                text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected', 'expired')),
  responded_by          uuid REFERENCES public.users(id) ON DELETE SET NULL,
  responded_at          timestamptz,
  expires_at            timestamptz NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now()
);

-- Indexes for active proposal lookup and expiration cleanup
CREATE INDEX IF NOT EXISTS idx_route_proposals_session_status ON public.session_route_proposals(session_id, status);
CREATE INDEX IF NOT EXISTS idx_route_proposals_expires ON public.session_route_proposals(expires_at);

-- Enable RLS
ALTER TABLE public.session_route_proposals ENABLE ROW LEVEL SECURITY;

-- Session participants can select their proposals
DROP POLICY IF EXISTS "route_proposals_select_participant" ON public.session_route_proposals;
CREATE POLICY "route_proposals_select_participant"
  ON public.session_route_proposals FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.sessions s
      WHERE s.id = session_id
        AND (s.creator_id = auth.uid() OR s.partner_id = auth.uid())
        AND s.status = 'active'
    )
  );

-- Session participants can create route proposals
DROP POLICY IF EXISTS "route_proposals_insert_participant" ON public.session_route_proposals;
CREATE POLICY "route_proposals_insert_participant"
  ON public.session_route_proposals FOR INSERT
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.sessions s
      WHERE s.id = session_id
        AND (s.creator_id = auth.uid() OR s.partner_id = auth.uid())
        AND s.status = 'active'
    )
  );

-- Session participants can update their proposals (e.g. decide)
DROP POLICY IF EXISTS "route_proposals_update_participant" ON public.session_route_proposals;
CREATE POLICY "route_proposals_update_participant"
  ON public.session_route_proposals FOR UPDATE
  USING (
    EXISTS (
      SELECT 1 FROM public.sessions s
      WHERE s.id = session_id
        AND (s.creator_id = auth.uid() OR s.partner_id = auth.uid())
        AND s.status = 'active'
    )
  );

-- ─── Atomic Route Proposal Decision Function ─────────────────
CREATE OR REPLACE FUNCTION public.decide_route_proposal(
  p_session_id    uuid,
  p_proposal_id   text,
  p_responder_id  uuid,
  p_decision      text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_session record;
  v_proposal record;
BEGIN
  IF p_decision NOT IN ('accepted', 'rejected') THEN
    RETURN jsonb_build_object('success', false, 'code', 'INVALID_DECISION', 'error', 'Decision must be accepted or rejected');
  END IF;

  -- 1. Verify active session
  SELECT id, creator_id, partner_id, status
  INTO v_session
  FROM public.sessions
  WHERE id = p_session_id;

  IF NOT FOUND OR v_session.status != 'active' THEN
    RETURN jsonb_build_object('success', false, 'code', 'SESSION_NOT_ACTIVE', 'error', 'Session is not active');
  END IF;

  IF v_session.creator_id != p_responder_id AND (v_session.partner_id IS NULL OR v_session.partner_id != p_responder_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'UNAUTHORIZED', 'error', 'User is not a participant in this session');
  END IF;

  -- 2. Atomically update proposal
  UPDATE public.session_route_proposals
  SET
    status = p_decision,
    responded_by = p_responder_id,
    responded_at = now()
  WHERE id = p_proposal_id
    AND session_id = p_session_id
    AND status = 'pending'
    AND expires_at > now()
    AND created_by != p_responder_id
  RETURNING * INTO v_proposal;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'success', true,
      'proposal', jsonb_build_object(
        'id', v_proposal.id,
        'proposalId', v_proposal.id,
        'sessionId', v_proposal.session_id,
        'createdBy', v_proposal.created_by,
        'proposerUserId', v_proposal.created_by,
        'destinationVersion', v_proposal.destination_version,
        'destinationName', v_proposal.destination_name,
        'routeSummary', v_proposal.route_summary,
        'status', v_proposal.status,
        'respondedBy', v_proposal.responded_by,
        'respondedAt', to_char(v_proposal.responded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'expiresAt', to_char(v_proposal.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'createdAt', to_char(v_proposal.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )
    );
  END IF;

  -- 3. If update returned 0 rows, diagnose exact reason
  SELECT * INTO v_proposal
  FROM public.session_route_proposals
  WHERE id = p_proposal_id AND session_id = p_session_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'code', 'NOT_FOUND', 'error', 'Route proposal not found');
  ELSIF v_proposal.created_by = p_responder_id THEN
    RETURN jsonb_build_object('success', false, 'code', 'SELF_DECISION', 'error', 'Proposer cannot decide on their own route proposal');
  ELSIF v_proposal.expires_at <= now() THEN
    RETURN jsonb_build_object('success', false, 'code', 'EXPIRED', 'error', 'Route proposal has expired');
  ELSE
    RETURN jsonb_build_object('success', false, 'code', 'ALREADY_DECIDED', 'error', 'Route proposal is already ' || v_proposal.status);
  END IF;
END;
$$;

-- ─── Auto-cleanup Expired Route Proposals (> 1 hour old) ─────
CREATE OR REPLACE FUNCTION public.cleanup_expired_route_proposals()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  DELETE FROM public.session_route_proposals
  WHERE expires_at < now() - INTERVAL '1 hour';
END;
$$;

-- ─── Grants ──────────────────────────────────────────────────
GRANT EXECUTE ON FUNCTION public.save_music_state TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.decide_route_proposal TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_route_proposals TO authenticated, service_role;
