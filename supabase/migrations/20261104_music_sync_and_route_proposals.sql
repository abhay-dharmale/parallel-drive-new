-- ============================================================
-- Migration: 20261104_music_sync_and_route_proposals.sql
-- Parallel Drive: Music Synchronization V2 & Route Proposal Persistence
-- DO NOT EXECUTE AUTOMATICALLY AGAINST PRODUCTION.
-- The user will review and execute in Supabase SQL editor.
-- ============================================================

-- ─── 0. Schema Hardening & Pre-requisites ─────────────────────
-- Revoke CREATE on public schema from untrusted roles to ensure search_path safety
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- Ensure destination columns exist on parent sessions table
ALTER TABLE public.sessions ADD COLUMN IF NOT EXISTS destination_version bigint NOT NULL DEFAULT 0;
ALTER TABLE public.sessions ADD COLUMN IF NOT EXISTS destination_name text;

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

-- Participants of the session can read the authoritative music state (SELECT only)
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

-- STRICT SECURITY: DROP all client direct INSERT/UPDATE/DELETE policies.
-- Mutations MUST be executed via the authoritative save_music_state RPC by service_role.
DROP POLICY IF EXISTS "music_state_insert_participant" ON public.session_music_state;
DROP POLICY IF EXISTS "music_state_update_participant" ON public.session_music_state;
DROP POLICY IF EXISTS "music_state_delete_participant" ON public.session_music_state;

-- Revoke all direct mutations on session_music_state from clients; grant SELECT to authenticated
REVOKE ALL ON public.session_music_state FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.session_music_state TO authenticated;
GRANT ALL ON public.session_music_state TO service_role;


-- ─── 2. Durable Event Idempotency Store ──────────────────────
-- Persists historical committed playback events per session.
-- Ensures network retries of older events return the original committed state
-- even after subsequent events have advanced the current music state.
CREATE TABLE IF NOT EXISTS public.session_music_events (
  session_id                  uuid NOT NULL REFERENCES public.sessions(id) ON DELETE CASCADE,
  event_id                    text NOT NULL,
  revision                    integer NOT NULL CHECK (revision >= 1),
  payload_hash                text NOT NULL,
  state_snapshot              jsonb NOT NULL,
  created_at                  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_music_events_session_rev ON public.session_music_events(session_id, revision);
ALTER TABLE public.session_music_events ENABLE ROW LEVEL SECURITY;

-- STRICT SECURITY: session_music_events is backend-write-only.
REVOKE ALL ON public.session_music_events FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.session_music_events TO service_role;


-- ─── 3. Atomic Music State Persistence Function ───────────────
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
  v_existing_event record;
  v_incoming_hash text;
  v_new_revision integer;
  v_snapshot_json jsonb;
  v_result record;
BEGIN
  -- 1. Lock parent session row to strictly serialize concurrent first writes and updates.
  -- This guarantees that simultaneous initial writes serialize cleanly.
  SELECT id, creator_id, partner_id, status
  INTO v_session
  FROM public.sessions
  WHERE id = p_session_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Session not found' USING ERRCODE = 'P0002';
  END IF;

  IF v_session.status = 'ended' THEN
    RAISE EXCEPTION 'Session is ended' USING ERRCODE = 'P0003';
  END IF;

  IF v_session.creator_id != p_actor_id AND (v_session.partner_id IS NULL OR v_session.partner_id != p_actor_id) THEN
    RAISE EXCEPTION 'User is not a participant in this session' USING ERRCODE = '42501';
  END IF;

  -- 2. Compute canonical payload hash to verify idempotency contract
  v_incoming_hash := md5(
    p_song_id || '|' ||
    COALESCE(p_song_metadata::text, '{}') || '|' ||
    v_session.creator_id::text || '|' ||
    p_last_requested_by_user_id::text || '|' ||
    GREATEST(0, p_position_ms)::text || '|' ||
    p_is_playing::text || '|' ||
    COALESCE(p_start_at_server_ms::text, 'null')
  );

  -- 3. Check durable idempotency table before evaluating revision checks
  SELECT *
  INTO v_existing_event
  FROM public.session_music_events
  WHERE session_id = p_session_id AND event_id = p_event_id
  FOR UPDATE;

  IF FOUND THEN
    -- If event ID was reused with a different request payload, reject as key reuse
    IF v_existing_event.payload_hash IS DISTINCT FROM v_incoming_hash THEN
      RETURN jsonb_build_object(
        'success', false,
        'code', 'IDEMPOTENCY_KEY_REUSE',
        'error', 'Event ID reused with conflicting payload'
      );
    END IF;

    -- Exact payload match: return original committed snapshot idempotently
    RETURN jsonb_build_object(
      'success', true,
      'idempotent', true,
      'state', v_existing_event.state_snapshot
    );
  END IF;

  -- 4. Fetch current music state with row lock
  SELECT *
  INTO v_current
  FROM public.session_music_state
  WHERE session_id = p_session_id
  FOR UPDATE;

  IF FOUND THEN
    -- Mandatory revision validation for existing rows:
    -- p_expected_revision MUST be non-null and MUST exactly equal v_current.revision.
    -- NULL, negative numbers, 0, or any mismatch must all be rejected.
    IF p_expected_revision IS NULL OR p_expected_revision IS DISTINCT FROM v_current.revision THEN
      RETURN jsonb_build_object(
        'success', false,
        'code', 'REVISION_CONFLICT',
        'error', 'Expected revision does not match current revision',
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
    -- Initial write validation:
    -- Nonexistent state requires p_expected_revision to be non-null and exactly 0.
    -- NULL, negative numbers, or > 0 must all be rejected.
    IF p_expected_revision IS NULL OR p_expected_revision IS DISTINCT FROM 0 THEN
      RETURN jsonb_build_object(
        'success', false,
        'code', 'REVISION_CONFLICT',
        'error', 'Initial write requires expected revision 0',
        'currentRevision', 0,
        'expectedRevision', p_expected_revision
      );
    END IF;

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

  -- Build canonical snapshot JSON
  v_snapshot_json := jsonb_build_object(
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
  );

  -- 5. Insert durable idempotency record in the same atomic transaction
  INSERT INTO public.session_music_events (
    session_id,
    event_id,
    revision,
    payload_hash,
    state_snapshot,
    created_at
  ) VALUES (
    p_session_id,
    p_event_id,
    v_result.revision,
    v_incoming_hash,
    v_snapshot_json,
    now()
  );

  RETURN jsonb_build_object(
    'success', true,
    'idempotent', false,
    'state', v_snapshot_json
  );
END;
$$;


-- ─── 4. Session Route Proposals (Privacy-Preserving) ─────────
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

-- Idempotent column additions for existing installations
ALTER TABLE public.session_route_proposals ADD COLUMN IF NOT EXISTS destination_version bigint NOT NULL DEFAULT 0;
ALTER TABLE public.session_route_proposals ADD COLUMN IF NOT EXISTS destination_name text NOT NULL DEFAULT '';
ALTER TABLE public.session_route_proposals ADD COLUMN IF NOT EXISTS route_summary jsonb NOT NULL DEFAULT '{}'::jsonb;

-- Indexes for active proposal lookup and expiration cleanup
CREATE INDEX IF NOT EXISTS idx_route_proposals_session_status ON public.session_route_proposals(session_id, status);
CREATE INDEX IF NOT EXISTS idx_route_proposals_expires ON public.session_route_proposals(expires_at);

-- Enable RLS
ALTER TABLE public.session_route_proposals ENABLE ROW LEVEL SECURITY;

-- Session participants can select their proposals (SELECT only)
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

-- STRICT SECURITY: DROP all client direct INSERT/UPDATE/DELETE policies.
-- Decisions and proposal creations are mediated by the backend / RPC.
DROP POLICY IF EXISTS "route_proposals_insert_participant" ON public.session_route_proposals;
DROP POLICY IF EXISTS "route_proposals_update_participant" ON public.session_route_proposals;
DROP POLICY IF EXISTS "route_proposals_delete_participant" ON public.session_route_proposals;

-- Revoke all direct mutations on session_route_proposals from clients; grant SELECT to authenticated
REVOKE ALL ON public.session_route_proposals FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.session_route_proposals TO authenticated;
GRANT ALL ON public.session_route_proposals TO service_role;


-- ─── 5. Atomic Route Proposal Decision Function ───────────────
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

  -- 1. Lock parent session row and verify active status
  SELECT id, creator_id, partner_id, status, destination_version
  INTO v_session
  FROM public.sessions
  WHERE id = p_session_id
  FOR UPDATE;

  IF NOT FOUND OR v_session.status != 'active' THEN
    RETURN jsonb_build_object('success', false, 'code', 'SESSION_NOT_ACTIVE', 'error', 'Session is not active');
  END IF;

  IF v_session.creator_id != p_responder_id AND (v_session.partner_id IS NULL OR v_session.partner_id != p_responder_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'UNAUTHORIZED', 'error', 'User is not a participant in this session');
  END IF;

  -- 2. Fetch proposal with row lock
  SELECT * INTO v_proposal
  FROM public.session_route_proposals
  WHERE id = p_proposal_id AND session_id = p_session_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'code', 'NOT_FOUND', 'error', 'Route proposal not found');
  ELSIF v_proposal.created_by = p_responder_id THEN
    RETURN jsonb_build_object('success', false, 'code', 'SELF_DECISION', 'error', 'Proposer cannot decide on their own route proposal');
  ELSIF v_proposal.expires_at <= now() THEN
    RETURN jsonb_build_object('success', false, 'code', 'EXPIRED', 'error', 'Route proposal has expired');
  ELSIF v_proposal.status != 'pending' THEN
    RETURN jsonb_build_object('success', false, 'code', 'ALREADY_DECIDED', 'error', 'Route proposal is already ' || v_proposal.status);
  END IF;

  -- 3. Destination version match check on acceptance:
  -- Proposal must strictly match current session destination version.
  -- Any discrepancy (including 0 vs non-zero or mismatched versions) is rejected.
  IF p_decision = 'accepted' THEN
    IF v_proposal.destination_version IS DISTINCT FROM v_session.destination_version THEN
      RETURN jsonb_build_object(
        'success', false,
        'code', 'DESTINATION_OBSOLETE',
        'error', 'Route proposal is for an obsolete destination version',
        'sessionDestinationVersion', v_session.destination_version,
        'proposalDestinationVersion', v_proposal.destination_version
      );
    END IF;

    -- Atomically advance session's destination version and name
    UPDATE public.sessions
    SET
      destination_version = v_session.destination_version + 1,
      destination_name = v_proposal.destination_name
    WHERE id = p_session_id;
  END IF;

  -- 4. Atomically update proposal status
  UPDATE public.session_route_proposals
  SET
    status = p_decision,
    responded_by = p_responder_id,
    responded_at = now()
  WHERE id = p_proposal_id
    AND session_id = p_session_id
    AND status = 'pending'
  RETURNING * INTO v_proposal;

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
END;
$$;


-- ─── 5.1. Atomic Destination Update Function ──────────────────
-- Authoritatively updates session destination and atomically increments destination_version
-- using a SELECT ... FOR UPDATE row lock to serialize concurrent updates.
CREATE OR REPLACE FUNCTION public.update_session_destination(
  p_session_id        uuid,
  p_actor_id          uuid,
  p_destination_name  text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_session record;
BEGIN
  IF p_destination_name IS NULL OR trim(p_destination_name) = '' THEN
    RETURN jsonb_build_object('success', false, 'code', 'INVALID_DESTINATION', 'error', 'Valid destinationName is required');
  END IF;

  -- 1. Lock session row FOR UPDATE to verify active status and membership
  SELECT id, creator_id, partner_id, status, destination_version
  INTO v_session
  FROM public.sessions
  WHERE id = p_session_id
  FOR UPDATE;

  IF NOT FOUND OR v_session.status != 'active' THEN
    RETURN jsonb_build_object('success', false, 'code', 'SESSION_NOT_ACTIVE', 'error', 'Session is not active');
  END IF;

  IF v_session.creator_id != p_actor_id AND (v_session.partner_id IS NULL OR v_session.partner_id != p_actor_id) THEN
    RETURN jsonb_build_object('success', false, 'code', 'UNAUTHORIZED', 'error', 'User is not a participant in this session');
  END IF;

  -- 2. Atomically update destination and increment version based on locked row
  UPDATE public.sessions
  SET
    destination_name = trim(p_destination_name),
    destination_version = COALESCE(v_session.destination_version, 0) + 1
  WHERE id = p_session_id
  RETURNING destination_name, destination_version INTO v_session;

  RETURN jsonb_build_object(
    'success', true,
    'destinationName', v_session.destination_name,
    'destinationVersion', v_session.destination_version
  );
END;
$$;


-- ─── 6. Auto-cleanup Expired Route Proposals (> 1 hour old) ─────
-- Retention Policy: Retains decided and expired proposals for 1 hour to allow
-- post-decision polling and audit trail before purging.
-- SCHEDULING REQUIREMENT:
-- PostgreSQL functions do not execute automatically without an external trigger.
-- Operators must configure one of:
-- 1. pg_cron (Supabase Dashboard -> Database -> Extensions -> pg_cron):
--    SELECT cron.schedule('cleanup-expired-proposals', '*/15 * * * *', 'SELECT public.cleanup_expired_route_proposals()');
-- 2. OR an external cron job / GitHub Action invoking an administrative endpoint.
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


-- ─── 7. Function Privileges ──────────────────────────────────
-- STRICT SECURITY: Revoke execute privileges from anon, authenticated and PUBLIC.
-- Only service_role (the backend) may invoke these RPCs.
REVOKE EXECUTE ON FUNCTION public.save_music_state(uuid, uuid, integer, text, text, jsonb, uuid, uuid, integer, boolean, bigint) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.decide_route_proposal(uuid, text, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.update_session_destination(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.cleanup_expired_route_proposals() FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.save_music_state(uuid, uuid, integer, text, text, jsonb, uuid, uuid, integer, boolean, bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public.decide_route_proposal(uuid, text, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.update_session_destination(uuid, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_route_proposals() TO service_role;
