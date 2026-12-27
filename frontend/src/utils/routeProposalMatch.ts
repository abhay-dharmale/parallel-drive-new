/**
 * routeProposalMatch.ts — cross-device route identity for proposals.
 *
 * Why this exists (device test 2026-12-27: partner tapped
 * "Keep New Route", route stayed old):
 *
 * A route option's `id` is a corridor fingerprint sampled from the
 * proposer's OWN origin geometry, and its `title` is a generic rank
 * label ("Fastest", "Alt 1", "Alt 2", "No Tolls") assigned per
 * device. Neither identifies the same physical corridor on the
 * partner's phone:
 *   - fingerprint id: different origin => different hash, never matches;
 *   - rank title: "Alt 1" on my phone may be a different corridor —
 *     or the very route the partner already has selected — on theirs,
 *     and may not exist at all if their candidate set filtered it.
 * The old accept path matched on exactly those two fields, so
 * "Keep New" either auto-rejected as unmatched or re-selected the
 * route already on screen. Both read as "route stayed old".
 *
 * Corridor identity that DOES travel (and carries no coordinates,
 * keeping the proposal privacy invariant): the major road names the
 * route actually drives, ranked by distance driven on each. Two
 * devices routing to the same destination via the same corridor
 * share those names even from different origins; different corridors
 * diverge. Matching scores road-name overlap, with the proposer's
 * delta-vs-primary as a tiebreak.
 *
 * Pure and dependency-free so the semantics are unit-testable.
 */

export interface RouteIdentity {
  routeId?: string;
  routeTitle?: string;
  summary?: string;
  /** Major road names, most-driven first. No coordinates, ever. */
  corridorRoads?: string[];
  deltaDistanceMeters?: number;
  deltaDurationSeconds?: number;
  destinationName?: string;
}

export interface MatchableRouteOption {
  id: string;
  title?: string;
  summary?: string;
  isPrimary?: boolean;
  distanceMeters?: number;
  durationSeconds?: number;
  deltaDistanceMeters?: number;
  deltaDurationSeconds?: number;
  steps?: { name?: string; distanceMeters?: number }[] | null;
}

/** Rank labels assigned per device — never corridor identity. */
const GENERIC_TITLES = new Set(['fastest', 'fastest route', 'alt 1', 'alt 2', 'alt 3']);

export function normalizeRoadName(name: unknown): string {
  return typeof name === 'string'
    ? name.trim().toLowerCase().replace(/\s+/g, ' ')
    : '';
}

/**
 * Major roads of a route: step distance aggregated per road name,
 * keeping roads driven for at least max(400 m, 10% of the route),
 * most-driven first, capped at 6. Short local streets near each
 * device's own origin drop out — exactly the part that differs
 * between the two phones.
 */
export function corridorRoadsForOption(
  option: MatchableRouteOption | null | undefined
): string[] {
  if (!option) return [];
  const byRoad = new Map<string, { label: string; meters: number }>();
  let total = 0;
  for (const step of option.steps ?? []) {
    const label = typeof step?.name === 'string' ? step.name.trim() : '';
    const key = normalizeRoadName(label);
    const meters = Number(step?.distanceMeters ?? 0);
    if (!key || !Number.isFinite(meters) || meters <= 0) continue;
    total += meters;
    const prev = byRoad.get(key);
    byRoad.set(key, { label: prev?.label ?? label, meters: (prev?.meters ?? 0) + meters });
  }
  if (byRoad.size === 0) {
    // No steps (legacy/cached option): fall back to the "Via X"
    // summary road, the only corridor hint available.
    const summary = typeof option.summary === 'string' ? option.summary.trim() : '';
    const via = summary.replace(/^via\s+/i, '');
    return via && via.toLowerCase() !== summary.toLowerCase() ? [via] : [];
  }
  const floor = Math.max(400, total * 0.1);
  const ranked = [...byRoad.values()].sort((a, b) => b.meters - a.meters);
  const major = ranked.filter((r) => r.meters >= floor).slice(0, 6);
  // A short trip may have no road over the floor; the single
  // most-driven road is still a better identity than none.
  return (major.length > 0 ? major : ranked.slice(0, 1)).map((r) => r.label);
}

export function routeIdentityForOption(
  option: MatchableRouteOption,
  destinationName?: string
): RouteIdentity {
  return {
    routeId: option.id,
    routeTitle: option.title,
    summary: option.summary,
    corridorRoads: corridorRoadsForOption(option),
    deltaDistanceMeters: option.deltaDistanceMeters,
    deltaDurationSeconds: option.deltaDurationSeconds,
    destinationName,
  };
}

function deltaCloseness(
  identity: RouteIdentity,
  option: MatchableRouteOption
): number {
  // 0 = identical delta vs primary, grows with divergence. Only a
  // tiebreak: origins differ, so deltas are comparable, not equal.
  let score = 0;
  if (Number.isFinite(identity.deltaDistanceMeters) && Number.isFinite(option.deltaDistanceMeters)) {
    score += Math.abs((identity.deltaDistanceMeters as number) - (option.deltaDistanceMeters as number)) / 1000;
  }
  if (Number.isFinite(identity.deltaDurationSeconds) && Number.isFinite(option.deltaDurationSeconds)) {
    score += Math.abs((identity.deltaDurationSeconds as number) - (option.deltaDurationSeconds as number)) / 60;
  }
  return score;
}

/**
 * Find the local alternative that is the same corridor the partner
 * proposed. Returns null when nothing credibly matches — the caller
 * must then say so honestly instead of pretending to accept.
 *
 * Order: exact id (same device / same-origin refetch) → corridor
 * road overlap → unique summary match → distinctive title
 * ("No Tolls" is a costing profile, hence meaningful; rank labels
 * are not and never match on their own).
 */
export function matchProposedRoute<T extends MatchableRouteOption>(
  alternatives: readonly T[] | null | undefined,
  identity: RouteIdentity | null | undefined
): T | null {
  if (!alternatives || alternatives.length === 0 || !identity) return null;

  if (identity.routeId) {
    const byId = alternatives.find((r) => r.id === identity.routeId);
    if (byId) return byId;
  }

  const wanted = (identity.corridorRoads ?? [])
    .map(normalizeRoadName)
    .filter(Boolean);
  if (wanted.length > 0) {
    const wantedSet = new Set(wanted);
    let best: T | null = null;
    let bestScore = -Infinity;
    for (const option of alternatives) {
      const roads = corridorRoadsForOption(option).map(normalizeRoadName);
      if (roads.length === 0) continue;
      const shared = roads.filter((r) => wantedSet.has(r)).length;
      if (shared === 0) continue;
      // Coverage of the smaller corridor, so a primary that merely
      // shares the first highway leg cannot outscore the alternative
      // that shares the whole corridor; delta breaks remaining ties.
      const coverage = shared / Math.min(wanted.length, roads.length);
      const score = coverage * 100 + shared - deltaCloseness(identity, option);
      if (score > bestScore) {
        bestScore = score;
        best = option;
      }
    }
    // Require real overlap: at least half the smaller corridor, or
    // two shared major roads. One incidental shared street is not
    // the proposed route.
    if (best) {
      const bestRoads = corridorRoadsForOption(best).map(normalizeRoadName);
      const shared = bestRoads.filter((r) => wantedSet.has(r)).length;
      const coverage = shared / Math.min(wanted.length, bestRoads.length);
      if (coverage >= 0.5 || shared >= 2) return best;
    }
  }

  const summary = normalizeRoadName(identity.summary);
  if (summary && !GENERIC_TITLES.has(summary)) {
    const bySummary = alternatives.filter(
      (r) => normalizeRoadName(r.summary) === summary
    );
    if (bySummary.length === 1) return bySummary[0];
    if (bySummary.length > 1) {
      return [...bySummary].sort(
        (a, b) => deltaCloseness(identity, a) - deltaCloseness(identity, b)
      )[0];
    }
  }

  const title = normalizeRoadName(identity.routeTitle);
  if (title && !GENERIC_TITLES.has(title)) {
    const byTitle = alternatives.filter(
      (r) => normalizeRoadName(r.title) === title
    );
    if (byTitle.length > 0) {
      return [...byTitle].sort(
        (a, b) => deltaCloseness(identity, a) - deltaCloseness(identity, b)
      )[0];
    }
  }

  return null;
}

/**
 * Selection after a refetch. Fingerprint ids change when the origin
 * moves (the geometry's first sample moves), so id-only selection
 * silently fell back to the primary — the accepted/proposed route
 * "reverted to old" on the next 50 m refetch. Re-match the last
 * selected corridor identity before falling back.
 */
export function resolveSelectedRoute<T extends MatchableRouteOption>(
  alternatives: readonly T[] | null | undefined,
  selectedRouteId: string | null | undefined,
  lastSelectedIdentity: RouteIdentity | null | undefined
): T | null {
  if (!alternatives || alternatives.length === 0) return null;
  if (selectedRouteId) {
    const byId = alternatives.find((r) => r.id === selectedRouteId);
    if (byId) return byId;
  }
  const byCorridor = matchProposedRoute(alternatives, lastSelectedIdentity);
  if (byCorridor) return byCorridor;
  return alternatives.find((r) => r.isPrimary) ?? alternatives[0];
}

/** A proposal made against a destination that has since changed is
 *  stale: applying it would switch corridors for the wrong trip. */
export function isProposalStaleForDestination(
  proposalDestinationName: string | null | undefined,
  currentDestinationName: string | null | undefined
): boolean {
  const proposed = normalizeRoadName(proposalDestinationName);
  const current = normalizeRoadName(currentDestinationName);
  if (!proposed || !current) return false;
  return proposed !== current;
}

/** How long a route suggestion stays open (backend: 2 minutes). */
export const PROPOSAL_WINDOW_MS = 120_000;

/** Local deadline for a suggestion that has `remaining` ms left. */
export function proposalDeadline(remaining: unknown, nowMs: number): number {
  const left =
    typeof remaining === 'number' && Number.isFinite(remaining)
      ? Math.min(PROPOSAL_WINDOW_MS, Math.max(0, remaining))
      : PROPOSAL_WINDOW_MS;
  return nowMs + left;
}

export function isProposalExpired(
  proposal: { expiresAtMs?: number | null },
  nowMs: number
): boolean {
  return typeof proposal.expiresAtMs === 'number' && nowMs >= proposal.expiresAtMs;
}

/**
 * Was this suggestion made for a different destination than the one
 * shown now? The server's destination version decides when both sides
 * know it (two places can share a name); the name otherwise. With the
 * destination cleared there is nothing left to route to.
 */
export function isProposalObsolete(
  proposal: { destinationName?: string | null; destinationVersion?: number | null },
  current: { name: string; serverVersion: number | null } | null
): boolean {
  if (!current) return true;
  const proposed = proposal.destinationVersion;
  if (typeof proposed === 'number' && proposed > 0 && current.serverVersion !== null) {
    return proposed !== current.serverVersion;
  }
  return isProposalStaleForDestination(proposal.destinationName, current.name);
}

// Phase 3B: there is deliberately no proposer-side decision gate
// here any more. Votes are local-decide + tally (groupSemantics):
// a decline never reverts the proposer and no majority binds
// anyone, so nothing on the proposer's device "applies" a vote
// to their route — it only counts it.
