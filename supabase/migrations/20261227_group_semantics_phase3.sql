-- ============================================================
-- Migration: 20261227_group_semantics_phase3.sql
-- Parallel Drive — 5-device Phase 3B group semantics:
-- route-proposal local-decide + tally, destination attribution.
--
-- APPLY ORDER: Phase 1 + Phase 2 migrations first, then THIS
-- migration, then deploy the Phase 3B backend. The backend
-- tolerates this migration being absent (destination writes fall
-- back to the legacy columns; the old decide RPC still answers),
-- but per-voter tally + attribution/cooldown only exist once it
-- is applied.
--
-- Semantics change (deliberate): a route-proposal "decision" is
-- now one member's local vote. It NEVER flips the proposal to a
-- global accepted/rejected, NEVER bumps destination_version, and
-- NEVER binds another driver. First vote per member wins;
-- repeats are idempotent and return the recorded vote + tally.
--
-- Idempotent: safe to run more than once.
--
-- Rollback: redeploy the Phase 2 backend first, then optionally
-- drop session_route_proposal_votes and the destination_set_*
-- columns and re-run decide_route_proposal from
-- 20261227_session_participants.sql (first-decision semantics).
-- ============================================================

-- ─── 1. Destination attribution ──────────────────────────────
-- Anyone in the drive may set/change/clear the shared
-- destination; these columns record WHO (authenticated actor,
-- written by the backend only) and WHEN, powering attribution
-- copy and the other-person cooldown.
alter table public.sessions
  add column if not exists destination_set_by uuid
    references public.users(id) on delete set null;
alter table public.sessions
  add column if not exists destination_set_at timestamptz;

comment on column public.sessions.destination_set_by is
  'Authenticated participant who last set/cleared the shared destination (attribution + cooldown). Backend-written only.';
comment on column public.sessions.destination_set_at is
  'When destination_set_by last changed the shared destination.';

-- ─── 2. Per-member route-proposal votes ──────────────────────
create table if not exists public.session_route_proposal_votes (
  proposal_id text not null
    references public.session_route_proposals(id) on delete cascade,
  session_id  uuid not null
    references public.sessions(id) on delete cascade,
  voter_id    uuid not null
    references public.users(id) on delete cascade,
  decision    text not null check (decision in ('accepted', 'rejected')),
  created_at  timestamptz not null default now(),
  primary key (proposal_id, voter_id)
);

create index if not exists idx_route_proposal_votes_session
  on public.session_route_proposal_votes(session_id, proposal_id);

-- Fail closed for clients: votes are written/read only through
-- the backend (service_role) and the decide RPC below. No client
-- SELECT grant — a member cannot enumerate who voted how by
-- querying the table directly; the API returns counts only.
alter table public.session_route_proposal_votes enable row level security;
revoke all on public.session_route_proposal_votes from public, anon, authenticated;
grant all on public.session_route_proposal_votes to service_role;

-- ─── 3. decide_route_proposal: local vote + tally ────────────
create or replace function public.decide_route_proposal(
  p_session_id    uuid,
  p_proposal_id   text,
  p_responder_id  uuid,
  p_decision      text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_session record;
  v_proposal record;
  v_recorded text;
  v_inserted boolean := false;
  v_accepted integer := 0;
  v_declined integer := 0;
begin
  if p_decision not in ('accepted', 'rejected') then
    return jsonb_build_object('success', false, 'code', 'INVALID_DECISION', 'error', 'Decision must be accepted or rejected');
  end if;

  -- 1. Lock parent session row and verify active status.
  select id, creator_id, partner_id, status, destination_version
  into v_session
  from public.sessions
  where id = p_session_id
  for update;

  if not found or v_session.status != 'active' then
    return jsonb_build_object('success', false, 'code', 'SESSION_NOT_ACTIVE', 'error', 'Session is not active');
  end if;

  -- Membership: roster, with legacy creator/partner fallback.
  -- A non-participant learns nothing about the proposal (IDOR).
  if not (
    exists (
      select 1 from public.session_participants sp
      where sp.session_id = p_session_id and sp.user_id = p_responder_id
    )
    or v_session.creator_id = p_responder_id
    or v_session.partner_id = p_responder_id
  ) then
    return jsonb_build_object('success', false, 'code', 'UNAUTHORIZED', 'error', 'User is not a participant in this session');
  end if;

  -- 2. Proposal must belong to THIS session (cross-session
  -- proposal ids are NOT_FOUND, never decided by proxy).
  select * into v_proposal
  from public.session_route_proposals
  where id = p_proposal_id and session_id = p_session_id
  for update;

  if not found then
    return jsonb_build_object('success', false, 'code', 'NOT_FOUND', 'error', 'Route proposal not found');
  elsif v_proposal.created_by = p_responder_id then
    return jsonb_build_object('success', false, 'code', 'SELF_DECISION', 'error', 'Proposer cannot decide on their own route proposal');
  elsif v_proposal.expires_at <= now() then
    return jsonb_build_object('success', false, 'code', 'EXPIRED', 'error', 'Route proposal has expired');
  elsif v_proposal.status != 'pending' then
    -- Only pre-Phase-3B proposals carry a global status; they
    -- expire within 2 minutes of creation.
    return jsonb_build_object('success', false, 'code', 'ALREADY_DECIDED', 'error', 'Route proposal is already ' || v_proposal.status);
  end if;

  -- 3. Accepting a suggestion for an obsolete destination is
  -- refused; declining one is always recordable.
  if p_decision = 'accepted'
     and v_proposal.destination_version is distinct from v_session.destination_version then
    return jsonb_build_object(
      'success', false,
      'code', 'DESTINATION_OBSOLETE',
      'error', 'Route proposal is for an obsolete destination version',
      'sessionDestinationVersion', v_session.destination_version,
      'proposalDestinationVersion', v_proposal.destination_version
    );
  end if;

  -- 4. Record THIS member's vote only. First vote wins; a repeat
  -- (retry, double-tap, changed mind) returns the recorded vote.
  -- The proposal row and the shared destination are NOT touched:
  -- no majority, no first-decision binding, no version bump.
  insert into public.session_route_proposal_votes
    (proposal_id, session_id, voter_id, decision)
  values (p_proposal_id, p_session_id, p_responder_id, p_decision)
  on conflict (proposal_id, voter_id) do nothing
  returning decision into v_recorded;

  if v_recorded is not null then
    v_inserted := true;
  else
    select decision into v_recorded
    from public.session_route_proposal_votes
    where proposal_id = p_proposal_id and voter_id = p_responder_id;
  end if;

  select
    count(*) filter (where decision = 'accepted'),
    count(*) filter (where decision = 'rejected')
  into v_accepted, v_declined
  from public.session_route_proposal_votes
  where proposal_id = p_proposal_id and session_id = p_session_id;

  return jsonb_build_object(
    'success', true,
    'code', 'VOTE_RECORDED',
    'decision', v_recorded,
    'duplicate', not v_inserted,
    'tally', jsonb_build_object(
      'accepted', v_accepted,
      'declined', v_declined,
      'total', v_accepted + v_declined
    ),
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
      'expiresAt', to_char(v_proposal.expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'createdAt', to_char(v_proposal.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    )
  );
end;
$$;

revoke execute on function public.decide_route_proposal(uuid, text, uuid, text) from public, anon, authenticated;
grant execute on function public.decide_route_proposal(uuid, text, uuid, text) to service_role;
