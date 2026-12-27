-- ============================================================
-- Migration: 20261227_session_pro_grace_phase3.sql
-- Parallel Drive — 5-device Phase 3A (group music + group Pro)
--
-- APPLY ORDER: Phase 1 + Phase 2 migrations first, then THIS
-- migration, then deploy the Phase 3A backend. The backend
-- tolerates this table being absent (grace reads/writes fail
-- soft and payer-present coverage still works), so a deploy that
-- races the migration degrades to pre-grace behaviour instead of
-- erroring — but payer-leaves grace only exists once this lands.
--
-- What this adds: session_pro_grace, one row per session
-- recording that a Pro payer covered this group and until when
-- (session end, capped by the payer's expiry and 48h). Written
-- by the backend (service_role) while the payer is present and
-- at the payer's leave; read by the backend when no present
-- member is Pro. Music lease/handover/election are broadcast
-- protocol only — the snapshot already persists the lease holder
-- in session_music_state.playback_authority_user_id (Phase 1),
-- so no music schema change is needed.
--
-- Idempotent: safe to run more than once.
-- Rollback: drop table public.session_pro_grace; (backend fails
-- soft without it; redeploy order does not matter).
-- ============================================================

create table if not exists public.session_pro_grace (
  session_id uuid primary key
    references public.sessions(id) on delete cascade,
  payer_user_id uuid not null
    references public.users(id) on delete cascade,
  -- Epoch ms bound: min(payer expiry, session max expiry, +48h),
  -- computed by the backend (lib/proEntitlement.proGraceExpiresAtMs).
  expires_at_ms bigint not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.session_pro_grace enable row level security;
-- Intentionally no policies: fail closed for anon/authenticated.
-- Only the backend (service_role, bypasses RLS) reads/writes it,
-- and only after its own participant check — a client can never
-- read, forge, or extend a grace grant directly.

comment on table public.session_pro_grace is
  'Phase 3A payer-leaves grace: one row per session, backend-only (RLS fail-closed, no policies). Records the Pro payer who covered the group and the session-end bound until which remaining members keep Pro after the payer leaves. Cascades with the session/user.';
