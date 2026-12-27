/**
 * groupSemantics.ts — pure Phase 3B rules for session routes
 * (no imports, unit-tested directly):
 *
 *  - Route proposals are local-decide + tally. A vote records
 *    one member's own choice; it never binds the group, never
 *    flips the proposal to a global accepted/rejected, and never
 *    touches the shared destination. The tally is counts only.
 *  - The destination is anyone-can-change with attribution and
 *    a short other-person cooldown, so two drivers cannot flap
 *    the shared destination back and forth. Attribution is
 *    always the authenticated actor — never a body field.
 */

export const DESTINATION_COOLDOWN_MS = 8_000;

export interface DestinationCooldownDecision {
  allowed: boolean;
  /** Milliseconds until a change by this actor is allowed. */
  retryAfterMs: number;
}

/**
 * Cooldown after SOMEONE ELSE's destination change. The same
 * actor may immediately fix their own change; a first change
 * (no recorded changer) is always allowed.
 */
export function destinationCooldown(args: {
  lastChangedBy: string | null | undefined;
  lastChangedAtMs: number | null | undefined;
  actorId: string;
  nowMs: number;
  cooldownMs?: number;
}): DestinationCooldownDecision {
  const { lastChangedBy, lastChangedAtMs, actorId, nowMs } = args;
  if (!lastChangedBy || lastChangedBy === actorId) {
    return { allowed: true, retryAfterMs: 0 };
  }
  if (typeof lastChangedAtMs !== 'number' || !Number.isFinite(lastChangedAtMs)) {
    return { allowed: true, retryAfterMs: 0 };
  }
  const cooldownMs = args.cooldownMs ?? DESTINATION_COOLDOWN_MS;
  const elapsed = nowMs - lastChangedAtMs;
  if (elapsed >= cooldownMs) return { allowed: true, retryAfterMs: 0 };
  return {
    allowed: false,
    retryAfterMs: Math.max(0, cooldownMs - Math.max(0, elapsed)),
  };
}

export interface ProposalVoteTally {
  accepted: number;
  declined: number;
  total: number;
}

/** Counts from vote rows. Unknown decisions never count. */
export function tallyProposalVotes(
  rows: readonly { decision?: unknown }[] | null | undefined
): ProposalVoteTally {
  let accepted = 0;
  let declined = 0;
  for (const row of rows ?? []) {
    if (row?.decision === 'accepted') accepted += 1;
    else if (row?.decision === 'rejected') declined += 1;
  }
  return { accepted, declined, total: accepted + declined };
}

/**
 * Normalise a tally arriving from the decide RPC (or absent on a
 * pre-Phase-3B RPC) into counts the client can render. Falls
 * back to the single recorded decision so an old RPC still
 * answers a sane 1-vote tally during the deploy window.
 */
export function normalizeVoteTally(
  raw: unknown,
  fallbackDecision?: unknown
): ProposalVoteTally {
  if (raw && typeof raw === 'object') {
    const t = raw as Record<string, unknown>;
    const accepted = Number(t.accepted);
    const declined = Number(t.declined);
    if (Number.isFinite(accepted) && Number.isFinite(declined)) {
      const a = Math.max(0, Math.trunc(accepted));
      const d = Math.max(0, Math.trunc(declined));
      return { accepted: a, declined: d, total: a + d };
    }
  }
  return tallyProposalVotes(
    fallbackDecision ? [{ decision: fallbackDecision }] : []
  );
}

/** True when a DB error means the Phase 3B columns are absent. */
export function isMissingGroupSemanticsColumn(error: unknown): boolean {
  const message =
    error && typeof error === 'object'
      ? String((error as { message?: unknown }).message ?? '')
      : '';
  const code =
    error && typeof error === 'object'
      ? String((error as { code?: unknown }).code ?? '')
      : '';
  return (
    code === '42703' ||
    /destination_set_by|destination_set_at|session_route_proposal_votes/.test(
      message
    )
  );
}
