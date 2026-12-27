/**
 * groupSemantics.ts — pure group-drive semantics (Phase 3B):
 * route-proposal local-decide + tally, vibe targeting + overlay
 * queue, destination governance. No React, no I/O; AppContext and
 * the screens own state and wiring, this module owns the rules so
 * they are unit-testable without a device.
 *
 * The load-bearing rule: nobody's tap reroutes anybody else.
 * A route proposal is a suggestion each driver decides on for
 * their own car only; the proposer sees a tally ("2 of 4
 * accepted"), never a binding result. There is no majority, no
 * first-decision-wins, and a decline never reverts the proposer
 * (they already chose that route for themselves).
 */

// ─── Route proposals: local decide + tally ─────────────────────

export type RouteVoteDecision = 'accepted' | 'rejected';

/** Votes keyed by voter user id. First vote per voter wins. */
export type RouteProposalVotes = Record<string, RouteVoteDecision>;

export interface ProposalTally {
  accepted: number;
  declined: number;
  /** Eligible voters who have not voted (yet). */
  pending: number;
  /** Eligible voters = everyone except the proposer, at proposal time. */
  eligible: number;
  /** "2 of 4 accepted" — the exact proposer-facing line. */
  label: string;
}

/**
 * Apply one vote. Only eligible voters count (the roster snapshot
 * taken when the proposal was made, proposer excluded by
 * construction), the first vote per voter wins, and anything else
 * returns the SAME votes object so callers can identity-check and
 * skip a dispatch/render. A forged vote naming a non-member, the
 * proposer, or a second decision from the same voter changes
 * nothing.
 */
export function applyProposalVote(
  votes: RouteProposalVotes,
  eligibleVoterIds: readonly string[],
  voterId: unknown,
  decision: unknown
): RouteProposalVotes {
  if (typeof voterId !== 'string' || voterId.length === 0) return votes;
  if (decision !== 'accepted' && decision !== 'rejected') return votes;
  if (!eligibleVoterIds.includes(voterId)) return votes;
  if (votes[voterId]) return votes;
  return { ...votes, [voterId]: decision };
}

export function proposalTally(
  votes: RouteProposalVotes,
  eligibleVoterIds: readonly string[]
): ProposalTally {
  let accepted = 0;
  let declined = 0;
  for (const id of eligibleVoterIds) {
    if (votes[id] === 'accepted') accepted += 1;
    else if (votes[id] === 'rejected') declined += 1;
  }
  const eligible = eligibleVoterIds.length;
  return {
    accepted,
    declined,
    pending: Math.max(0, eligible - accepted - declined),
    eligible,
    label: `${accepted} of ${eligible} accepted`,
  };
}

/** Incoming proposals queue behind one banner — never stacked. */
export const MAX_QUEUED_ROUTE_PROPOSALS = 3;

/**
 * Enqueue an incoming proposal. Duplicates (same id, e.g. the
 * reconnect catch-up racing the live broadcast) and overflow past
 * the cap return the same array identity. The head of the queue
 * is the one banner on screen; deciding/dismissing pops it and
 * the next suggestion shows. Overflow drops the NEW arrival: the
 * driver is already looking at a suggestion, and proposals expire
 * in 2 minutes anyway.
 */
export function enqueueRouteProposal<T extends { id: string }>(
  queue: readonly T[],
  proposal: T,
  max: number = MAX_QUEUED_ROUTE_PROPOSALS
): readonly T[] {
  if (!proposal || typeof proposal.id !== 'string' || !proposal.id) {
    return queue;
  }
  if (queue.some((p) => p.id === proposal.id)) return queue;
  if (queue.length >= max) return queue;
  return [...queue, proposal];
}

export function dequeueRouteProposal<T extends { id: string }>(
  queue: readonly T[]
): readonly T[] {
  return queue.length === 0 ? queue : queue.slice(1);
}

// ─── Vibes/messages: targeting + overlay queue ─────────────────

/**
 * Who a vibe is for. Absent/null/empty target = Everyone — that
 * is also what every old build sends, so old senders keep
 * reaching the whole group. A targeted vibe is for exactly one
 * member; every other receiver drops it silently (before sound,
 * throttle, or notification — a vibe meant for someone else must
 * not eat my rate budget or buzz my phone).
 */
export function vibeIsForMe(
  targetUserId: unknown,
  myUserId: string | null | undefined
): boolean {
  if (targetUserId === null || targetUserId === undefined || targetUserId === '') {
    return true;
  }
  return typeof targetUserId === 'string' && targetUserId === myUserId;
}

/** Normalise an untrusted target field off the wire. */
export function normalizeVibeTarget(targetUserId: unknown): string | null {
  return typeof targetUserId === 'string' && targetUserId.length > 0
    ? targetUserId
    : null;
}

export interface VibeOverlayItem {
  id: string;
  type: 'vibe' | 'message';
  emoji?: string;
  message?: string;
  fromName: string;
  /** Sender user id (roster-bound) — colour/name derive from it. */
  fromUserId?: string | null;
  /** Sender's server-stable colour slot, when known. */
  fromColorIndex?: number | null;
  /** True when this vibe was sent to me specifically. */
  targetedAtMe?: boolean;
  /** Coalesced repeat count ("👋 ×3"). 1/absent = single. */
  count?: number;
}

export const MAX_VIBE_OVERLAY_QUEUE = 3;

function sameVibe(a: VibeOverlayItem, b: VibeOverlayItem): boolean {
  return (
    (a.fromUserId ?? a.fromName) === (b.fromUserId ?? b.fromName) &&
    (a.emoji ?? '') === (b.emoji ?? '') &&
    (a.message ?? '') === (b.message ?? '') &&
    Boolean(a.targetedAtMe) === Boolean(b.targetedAtMe)
  );
}

/**
 * Overlay queue: at most 3 deep (the one showing + 2 waiting),
 * repeats from the same sender coalesce into a count instead of
 * replaying the pill ("👋 ×3"). A new distinct vibe at a full
 * queue replaces the last WAITING entry — the one on screen is
 * never yanked mid-read, and the newest signal wins the tail.
 */
export function enqueueVibeOverlay(
  queue: readonly VibeOverlayItem[],
  item: VibeOverlayItem,
  max: number = MAX_VIBE_OVERLAY_QUEUE
): readonly VibeOverlayItem[] {
  const existingIdx = queue.findIndex((q) => sameVibe(q, item));
  if (existingIdx >= 0) {
    const next = queue.slice();
    const existing = next[existingIdx];
    next[existingIdx] = { ...existing, count: (existing.count ?? 1) + 1 };
    return next;
  }
  if (queue.length < max) return [...queue, { ...item, count: item.count ?? 1 }];
  if (max <= 1) return queue;
  const next = queue.slice(0, max - 1);
  next.push({ ...item, count: item.count ?? 1 });
  return next;
}

export function dequeueVibeOverlay(
  queue: readonly VibeOverlayItem[]
): readonly VibeOverlayItem[] {
  return queue.length === 0 ? queue : queue.slice(1);
}

// ─── Destination governance ────────────────────────────────────

/**
 * Anyone in the drive may set/change/clear the shared
 * destination. The guard against a flap war is attribution plus
 * a short cooldown: after SOMEONE ELSE changes it, my change
 * waits a few seconds (I can still fix my own change instantly).
 * The backend enforces the same rule; this mirror keeps the
 * honest client from even attempting a doomed change.
 */
export const DESTINATION_COOLDOWN_MS = 8_000;

export const SHARED_DESTINATION_COPY =
  'Shared with everyone in this drive — anyone can change it.';
export const SHARED_DESTINATION_CLEAR_COPY =
  'Clear the destination for everyone in this drive?';

export interface DestinationLastChange {
  userId: string;
  displayName: string;
  atMs: number;
  kind: 'set' | 'cleared';
}

/** Milliseconds I must still wait before changing it; 0 = go. */
export function destinationCooldownRemainingMs(args: {
  lastChange: DestinationLastChange | null | undefined;
  myUserId: string | null | undefined;
  nowMs: number;
  cooldownMs?: number;
}): number {
  const { lastChange, myUserId, nowMs } = args;
  if (!lastChange || !myUserId) return 0;
  if (lastChange.userId === myUserId) return 0;
  const cooldownMs = args.cooldownMs ?? DESTINATION_COOLDOWN_MS;
  const elapsed = nowMs - lastChange.atMs;
  if (!Number.isFinite(elapsed) || elapsed >= cooldownMs) return 0;
  return Math.max(0, cooldownMs - Math.max(0, elapsed));
}

/** "Shared with everyone · set by Ana" / "… · cleared by Ben". */
export function destinationAttributionLabel(
  lastChange: DestinationLastChange | null | undefined,
  myUserId: string | null | undefined
): string {
  if (!lastChange) return 'Shared with everyone';
  const who =
    myUserId && lastChange.userId === myUserId ? 'you' : lastChange.displayName;
  return lastChange.kind === 'cleared'
    ? `Shared with everyone · cleared by ${who}`
    : `Shared with everyone · set by ${who}`;
}
