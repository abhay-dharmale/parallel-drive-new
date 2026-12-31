/**
 * groupSync.ts — 5-device Phase 3A group music logic. Pure, no I/O.
 *
 * Anyone-can-DJ, single-writer lease: the selector becomes tick
 * authority, the lease transfers on every select, and a silent
 * authority (>5s without a tick while playing) is replaced by a
 * deterministic election every device computes identically from
 * the roster — no server round-trip, no extra traffic on the
 * happy path.
 *
 * Start policy (hybrid): the selector collects music_ready into a
 * ready-set keyed (eventId, userId). The group starts when every
 * expected member is ready (or has declined) OR the 4s hybrid
 * timeout from the invite passes, whichever first, with a minimum
 * of one ready member. Start happens exactly once per event; a
 * ready that arrives after the start is a targeted catch-up for
 * that one device — the group is never restarted for a straggler
 * (the pre-Phase-3 handler re-ran the whole start on every ready,
 * which at 5 devices meant up to four restarts per select).
 */

import type { PlaybackPathKind } from './syncTiming';

/** Hybrid start timeout: all-ready starts sooner, this bounds the wait. */
export const GROUP_START_TIMEOUT_MS = 4_000;
/** Authority tick silence that triggers lease election. */
export const AUTHORITY_SILENCE_MS = 5_000;
/** Extra silence per election rank, so successors claim in order. */
export const ELECTION_RANK_STEP_MS = 5_000;
/** Longest silence allowed, whatever cadence a tick claims. */
const MAX_AUTHORITY_SILENCE_MS = 10_000;
const LEASE_CLAIM_REPEAT_MS = 2_000;
const HANDOVER_PRESENT_MS = 60_000;

export interface ReadyMember {
  userId: string;
  playbackPath: PlaybackPathKind | null;
  clockRttMs: number | null;
  readyAtMs: number;
}

export type HandshakeDecision =
  | { kind: 'wait' }
  /** Start the group now (exactly once); readyUserIds ride the start. */
  | { kind: 'start-group'; readyUserIds: string[] }
  /** Everyone declined / nobody expected: selector starts alone. */
  | { kind: 'start-solo' }
  /** Group already started: catch this one device up, touch nobody else. */
  | { kind: 'catch-up'; userId: string }
  | { kind: 'ignore' };

export interface MusicHandshake {
  eventId: string;
  songId: string | null;
  selectorUserId: string | null;
  eventSeq: number | null;
  /** Invite broadcast instant (selector clock); timeout runs from here. */
  invitedAtMs: number;
  /** Members the invite went to (roster minus selector), once known. */
  expectedUserIds: Set<string>;
  /** Ready-set keyed by userId — the (eventId, userId) key. */
  ready: Map<string, ReadyMember>;
  declinedUserIds: Set<string>;
  started: boolean;
  startedAtMs: number | null;
  /** Members who rode the group start (duplicates from them are noise). */
  startedWithUserIds: Set<string>;
  /** Shared start instant once scheduled, for pre-start catch-ups. */
  startAtServerMs: number | null;
  targetPositionMs: number | null;
  /** Last targeted catch-up per user, to dedupe ready resends. */
  catchUpAtMs: Map<string, number>;
}

export function createHandshake(
  eventId: string,
  invitedAtMs: number,
  songId: string | null = null
): MusicHandshake {
  return {
    eventId,
    songId,
    selectorUserId: null,
    eventSeq: null,
    invitedAtMs,
    expectedUserIds: new Set(),
    ready: new Map(),
    declinedUserIds: new Set(),
    started: false,
    startedAtMs: null,
    startedWithUserIds: new Set(),
    startAtServerMs: null,
    targetPositionMs: null,
    catchUpAtMs: new Map(),
  };
}

/**
 * Who a start waits for. A driver with no position for a minute is
 * offline: they catch up when they return instead of holding everyone.
 * No position yet (just joined, location off) still counts as here.
 */
export function presentReceiverIds(
  roster: ReadonlyArray<{ userId: string; lastFixAt: number | null }>,
  myUserId: string | undefined,
  nowMs: number
): string[] {
  return roster
    .filter((r) => r.userId && r.userId !== myUserId)
    .filter((r) => r.lastFixAt === null || nowMs - r.lastFixAt <= HANDOVER_PRESENT_MS)
    .map((r) => r.userId);
}

/** Every expected member has answered (ready or declined). */
export function allExpectedAnswered(hs: MusicHandshake): boolean {
  if (hs.expectedUserIds.size === 0) return false;
  for (const userId of hs.expectedUserIds) {
    if (!hs.ready.has(userId) && !hs.declinedUserIds.has(userId)) return false;
  }
  return true;
}

function decide(hs: MusicHandshake, nowMs: number): HandshakeDecision {
  if (hs.started) return { kind: 'ignore' };
  const readyCount = hs.ready.size;
  if (allExpectedAnswered(hs)) {
    return readyCount >= 1
      ? { kind: 'start-group', readyUserIds: [...hs.ready.keys()] }
      : { kind: 'start-solo' };
  }
  // Hybrid timeout: at least one ready member is enough; the rest
  // catch up targeted when (if) they ready. Zero ready at timeout
  // is the selector's solo fallback, not a group start.
  if (readyCount >= 1 && nowMs - hs.invitedAtMs >= GROUP_START_TIMEOUT_MS) {
    return { kind: 'start-group', readyUserIds: [...hs.ready.keys()] };
  }
  return { kind: 'wait' };
}

/**
 * Record one music_ready. `expectedUserIds` is the current roster
 * minus the selector; it is merged (never shrunk) so a member who
 * readied before the roster converged still counts, and a member
 * who leaves mid-handshake is removed via recordDeclined by the
 * caller reconciling membership.
 */
export function recordReady(
  hs: MusicHandshake,
  member: ReadyMember,
  expectedUserIds: readonly string[],
  nowMs: number
): HandshakeDecision {
  for (const userId of expectedUserIds) hs.expectedUserIds.add(userId);
  hs.expectedUserIds.add(member.userId);
  hs.declinedUserIds.delete(member.userId);
  const alreadyReady = hs.ready.has(member.userId);
  if (!alreadyReady) hs.ready.set(member.userId, member);

  if (hs.started) {
    // Late ready (or a watchdog resend after a lost start_at):
    // targeted catch-up for this device only. A duplicate from a
    // member who rode the start and is already playing is filtered
    // receiver-side (already-playing guard); here we only dedupe
    // catch-up storms from repeated resends.
    const lastCatchUp = hs.catchUpAtMs.get(member.userId) ?? 0;
    if (alreadyReady && nowMs - lastCatchUp < 3_000) return { kind: 'ignore' };
    hs.catchUpAtMs.set(member.userId, nowMs);
    return { kind: 'catch-up', userId: member.userId };
  }
  return decide(hs, nowMs);
}

/** A member declined (dismiss / prepare failed / left): stop waiting. */
export function recordDeclined(
  hs: MusicHandshake,
  userId: string,
  expectedUserIds: readonly string[],
  nowMs: number
): HandshakeDecision {
  for (const id of expectedUserIds) hs.expectedUserIds.add(id);
  hs.expectedUserIds.add(userId);
  if (!hs.ready.has(userId)) hs.declinedUserIds.add(userId);
  return decide(hs, nowMs);
}

/** Timeout tick (selector timer): start with whoever is ready. */
export function handshakeTimeoutDecision(
  hs: MusicHandshake,
  nowMs: number
): HandshakeDecision {
  return decide(hs, nowMs);
}

/**
 * Mark the group start as taken. Returns false when it was already
 * taken — the start-once guard every start path must pass.
 */
export function markStarted(
  hs: MusicHandshake,
  nowMs: number,
  startAtServerMs: number | null,
  targetPositionMs: number | null
): boolean {
  if (hs.started) return false;
  hs.started = true;
  hs.startedAtMs = nowMs;
  hs.startAtServerMs = startAtServerMs;
  hs.targetPositionMs = targetPositionMs;
  hs.startedWithUserIds = new Set(hs.ready.keys());
  return true;
}

/** Max start-path need inputs over the ready set (margin sizing). */
export function readySetMarginInputs(hs: MusicHandshake): {
  receiverPaths: PlaybackPathKind[];
  maxClockRttMs: number | null;
} {
  const receiverPaths: PlaybackPathKind[] = [];
  let maxClockRttMs: number | null = null;
  for (const member of hs.ready.values()) {
    if (member.playbackPath) receiverPaths.push(member.playbackPath);
    if (typeof member.clockRttMs === 'number' && Number.isFinite(member.clockRttMs)) {
      maxClockRttMs =
        maxClockRttMs === null
          ? member.clockRttMs
          : Math.max(maxClockRttMs, member.clockRttMs);
    }
  }
  return { receiverPaths, maxClockRttMs };
}

// ─── Outgoing handshake registry ───────────────────────────────────
// One live outgoing handshake per device (the selector's current
// select). Module-level so the invite broadcasters (MusicTab,
// MusicSearch, background migration) and the AppContext ready
// handler share one start-once truth without prop-drilling refs.
// Bounded: a new invite replaces the old; entries also age out.

let outgoing: MusicHandshake | null = null;

export function registerOutgoingInvite(
  eventId: string,
  songId: string | null,
  nowMs: number,
  selectorUserId?: string | null,
  eventSeq?: number | null
): MusicHandshake {
  if (outgoing && outgoing.eventId === eventId) {
    if (selectorUserId) outgoing.selectorUserId = selectorUserId;
    if (typeof eventSeq === 'number') outgoing.eventSeq = eventSeq;
    return outgoing;
  }
  outgoing = createHandshake(eventId, nowMs, songId);
  outgoing.selectorUserId = selectorUserId ?? null;
  outgoing.eventSeq = typeof eventSeq === 'number' ? eventSeq : null;
  return outgoing;
}

export function outgoingHandshake(eventId?: string): MusicHandshake | null {
  if (!outgoing) return null;
  if (eventId && outgoing.eventId !== eventId) return null;
  return outgoing;
}

/** True while a group start is still owed for this event. */
export function handshakePending(eventId: string): boolean {
  return Boolean(
    outgoing &&
      outgoing.eventId === eventId &&
      !outgoing.started &&
      outgoing.ready.size >= 1
  );
}

export function clearOutgoingHandshake(eventId?: string): void {
  if (!eventId || outgoing?.eventId === eventId) outgoing = null;
}

// ─── Lease election ────────────────────────────────────────────────

/**
 * How long an authority may be silent, given the tick cadence it
 * announced. On a weak link ticks are 2.5s apart and arrive 4-6s apart,
 * so a flat 5s took the lease from a phone that was still working.
 * Older apps announce nothing and keep the 5s rule.
 */
export function electionSilenceMs(tickEveryMs: unknown): number {
  if (typeof tickEveryMs !== 'number' || !(tickEveryMs > 0)) return AUTHORITY_SILENCE_MS;
  return Math.min(MAX_AUTHORITY_SILENCE_MS, Math.max(AUTHORITY_SILENCE_MS, tickEveryMs * 4));
}

/**
 * Who takes the music control when this phone must give it up: the
 * first member heard from recently. An offline one would leave the
 * group without a clock until the next election.
 */
export function handoverSuccessor(
  roster: ReadonlyArray<{ userId: string; lastFixAt: number | null }>,
  myUserId: string,
  nowMs: number
): string | null {
  const others = roster.filter((r) => r.userId !== myUserId);
  const present = others.find(
    (r) => r.lastFixAt !== null && nowMs - r.lastFixAt <= HANDOVER_PRESENT_MS
  );
  return (present ?? others[0])?.userId ?? null;
}

export interface HeldLease {
  eventId: string;
  previousAuthorityUserId: string;
  lastSentAtMs: number;
}

/**
 * The phone I took over from is still ticking: it missed my claim, and
 * two writers would pull the group apart. Say it again.
 */
export function shouldRepeatLeaseClaim(input: {
  lease: HeldLease | null;
  tickEventId: unknown;
  tickAuthorityUserId: unknown;
  nowMs: number;
}): boolean {
  const { lease } = input;
  return (
    !!lease &&
    input.tickEventId === lease.eventId &&
    input.tickAuthorityUserId === lease.previousAuthorityUserId &&
    input.nowMs - lease.lastSentAtMs >= LEASE_CLAIM_REPEAT_MS
  );
}

/**
 * Who may claim the lease now. Candidates are roster members in
 * join order excluding the silent authority; rank 0 is eligible
 * after AUTHORITY_SILENCE_MS, rank 1 after another step, etc., so
 * if the first successor is also dead the next claims without any
 * negotiation traffic. Every device computes the same answer from
 * the same roster, so exactly one device claims.
 */
export function electionClaimant(
  rosterUserIdsInJoinOrder: readonly string[],
  authorityUserId: string | null,
  silenceMs: number,
  allowedSilenceMs: number = AUTHORITY_SILENCE_MS
): string | null {
  if (!authorityUserId || silenceMs <= allowedSilenceMs) return null;
  const candidates = rosterUserIdsInJoinOrder.filter(
    (userId) => userId !== authorityUserId
  );
  for (let rank = 0; rank < candidates.length; rank += 1) {
    if (silenceMs > allowedSilenceMs + rank * ELECTION_RANK_STEP_MS) {
      // Highest eligible rank wins the computation; the caller only
      // acts when it IS that claimant, and lower ranks have had
      // their whole window already.
      if (
        rank === candidates.length - 1 ||
        silenceMs <= allowedSilenceMs + (rank + 1) * ELECTION_RANK_STEP_MS
      ) {
        return candidates[rank];
      }
    }
  }
  return null;
}

/**
 * Accept a lease claim? The claimant must be a roster member
 * claiming the current event from the current authority, and this
 * device must agree the authority went silent (or be the authority
 * yielding, or have been told by an explicit handover). A claim
 * naming a stale previous authority is a replay/race loser.
 */
export function leaseClaimAcceptable(input: {
  claimantUserId: unknown;
  previousAuthorityUserId: unknown;
  currentAuthorityUserId: string | null;
  selfUserId: string | null;
  rosterUserIds: readonly string[];
  silenceMs: number;
  viaHandover?: boolean;
}): boolean {
  const { claimantUserId, previousAuthorityUserId } = input;
  if (typeof claimantUserId !== 'string' || !claimantUserId) return false;
  if (claimantUserId === input.selfUserId) return false;
  if (!input.rosterUserIds.includes(claimantUserId)) return false;
  if (
    typeof previousAuthorityUserId !== 'string' ||
    previousAuthorityUserId !== input.currentAuthorityUserId
  ) {
    return false;
  }
  if (claimantUserId === input.currentAuthorityUserId) return false;
  if (input.viaHandover) return true;
  // The old authority yields to any valid claim against itself:
  // it may merely be on a weak link, and two tick writers is the
  // one outcome the lease exists to prevent.
  if (input.currentAuthorityUserId === input.selfUserId) return true;
  // Receivers allow 1s of clock/cadence disagreement with the
  // claimant's >5s silence measurement.
  return input.silenceMs > AUTHORITY_SILENCE_MS - 1_000;
}

// ─── Deterministic event ordering ──────────────────────────────────
// eventSeq is minted per device, so two members acting in the same
// instant can mint the same seq and arrival order used to decide —
// devices diverged. Equal seqs now tie-break on sender id: every
// device converges on the same winner regardless of arrival
// order. (Full server sequencing would need a persist round-trip
// before every broadcast; on a weak link that delays pause/select
// by an RTT for an ordering the tie-break already makes
// convergent. The persisted snapshot revision remains the server
// sequence for reconnect truth.)

export interface MusicOrderKey {
  seq: number;
  senderId: string;
}

/** True when `incoming` strictly supersedes `current`. */
export function musicOrderSupersedes(
  incoming: MusicOrderKey,
  current: MusicOrderKey
): boolean {
  if (incoming.seq !== current.seq) return incoming.seq > current.seq;
  return incoming.senderId > current.senderId;
}

// ─── Group Always-Allow with per-member mute ───────────────────────

/**
 * Auto-accept an invite? Global Always-Allow AND this sender not
 * muted. Muting is per member (one member's picks prompt, the
 * rest auto-accept) and purely local — never broadcast.
 */
export function alwaysAllowForSender(
  alwaysAllow: boolean,
  mutedSenderIds: readonly string[],
  senderUserId: unknown
): boolean {
  if (!alwaysAllow) return false;
  if (typeof senderUserId !== 'string' || !senderUserId) return false;
  return !mutedSenderIds.includes(senderUserId);
}

/** Parse the persisted mute list; anything malformed means no mutes. */
export function parseMutedSenders(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const entry of parsed) {
      if (typeof entry === 'string' && entry && !out.includes(entry)) {
        out.push(entry);
      }
      if (out.length >= 16) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function toggleMutedSender(
  mutedSenderIds: readonly string[],
  userId: string
): string[] {
  return mutedSenderIds.includes(userId)
    ? mutedSenderIds.filter((id) => id !== userId)
    : [...mutedSenderIds, userId].slice(-16);
}
