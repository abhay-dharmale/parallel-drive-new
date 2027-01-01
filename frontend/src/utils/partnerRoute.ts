/**
 * partnerRoute.ts — the single source of truth for meet / their-route
 * journey decisions (PR #33, meet-navigation audit §4).
 *
 * Pure logic only: no React, no React Native, no network. The hook
 * (hooks/usePartnerRoute) and the drive screen consume these
 * decisions; the unit tests drive them directly. Every number the
 * meet chip, the HUD, the voice and the camera quote derives from
 * one journey value tagged with what it was fetched FOR, so the UI
 * can never re-label an old journey with new inputs (audit D4).
 */

export interface LatLng {
  latitude: number;
  longitude: number;
}

export interface DestinationLike {
  lat: number;
  lng: number;
  name?: string;
}

export type PartnerMapMode = 'none' | 'theirs' | 'meet';

/** Refetch cadence floor for a live partner target (audit: keep). */
export const PARTNER_ROUTE_THROTTLE_MS = 15_000;
/** I must move this far from the fetched origin to refetch meet. */
export const MEET_MY_MOVE_METERS = 100;
/** Partner must move this far (their sent point is ~110 m-rounded). */
export const PARTNER_MOVE_METERS = 150;
/** Fix older than this: partner is stale (dim puck, "last seen"). */
export const PARTNER_STALE_MS = 15_000;
/**
 * A parked phone sends every 15 s at best, 28 s with a slow GPS: the
 * 15 s line made it blink between "live" and "last seen". It has not
 * moved, so a longer wait tells no lie.
 */
export const PARKED_STALE_MS = 35_000;
const PARKED_SPEED_MPS = 1.5;

export function staleAfterMs(speedMps: number | null | undefined): number {
  return typeof speedMps === 'number' && speedMps < PARKED_SPEED_MPS
    ? PARKED_STALE_MS
    : PARTNER_STALE_MS;
}
/** Fix older than this: stop routing to the frozen point. */
export const PARTNER_PAUSE_MS = 60_000;
/** Fix older than this: partner is offline; puck hides, meet exits. */
export const PARTNER_OFFLINE_MS = 120_000;
/** Sustained inside this distance = "you've met" (one definition). */
export const TOGETHER_METERS = 50;
export const TOGETHER_SUSTAIN_MS = 10_000;
/** Latch releases only beyond this (hysteresis vs GPS wander). */
export const TOGETHER_RELEASE_METERS = 150;
/** My fix coarser than this must not trigger a meet refetch. */
export const COARSE_ORIGIN_ACCURACY_METERS = 100;

/**
 * Near-partner final approach (2026-12-29): inside 300 m the old
 * cadence (refetch after I move 100 m / partner 150 m, 15 s
 * throttle) is useless — the whole remaining walk is smaller
 * than one trigger. Bands tighten as we close in. The road route
 * still targets the ~110 m-rounded partner point (provider
 * privacy rule unchanged); the final metres are guided LOCALLY
 * by the exact in-drive partner fix + bearing arrow, which never
 * leaves the phone.
 */
export const FINAL_APPROACH_METERS = 300;
export interface NearBand {
  throttleMs: number;
  myMoveMeters: number;
  partnerMoveMeters: number;
}
export function nearBand(distanceToPartnerMeters: number | null): NearBand {
  if (distanceToPartnerMeters != null && distanceToPartnerMeters <= 100) {
    return { throttleMs: 3_000, myMoveMeters: 10, partnerMoveMeters: 10 };
  }
  if (
    distanceToPartnerMeters != null &&
    distanceToPartnerMeters <= FINAL_APPROACH_METERS
  ) {
    return { throttleMs: 5_000, myMoveMeters: 25, partnerMoveMeters: 25 };
  }
  return {
    throttleMs: PARTNER_ROUTE_THROTTLE_MS,
    myMoveMeters: MEET_MY_MOVE_METERS,
    partnerMoveMeters: PARTNER_MOVE_METERS,
  };
}

export function distanceMeters(a: LatLng, b: LatLng): number {
  const R = 6371000;
  const dLat = ((b.latitude - a.latitude) * Math.PI) / 180;
  const dLng = ((b.longitude - a.longitude) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((a.latitude * Math.PI) / 180) *
      Math.cos((b.latitude * Math.PI) / 180) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  return 2 * R * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
}

/** Snap to the ~110 m partner-privacy grid (PR #27, 3 decimals). */
export function roundToPartnerGrid(coord: LatLng): LatLng {
  return {
    latitude: Math.round(coord.latitude * 1000) / 1000,
    longitude: Math.round(coord.longitude * 1000) / 1000,
  };
}

// ── Freshness: ONE truth (partnerLastFixAt) ─────────────────────────

export type PartnerFreshness = 'none' | 'live' | 'stale' | 'paused' | 'offline';

export function partnerFreshness(
  lastFixAt: number | null | undefined,
  now: number,
  speedMps?: number | null
): PartnerFreshness {
  if (lastFixAt == null || !isFinite(lastFixAt)) return 'none';
  const age = now - lastFixAt;
  if (age <= staleAfterMs(speedMps)) return 'live';
  if (age <= PARTNER_PAUSE_MS) return 'stale';
  if (age <= PARTNER_OFFLINE_MS) return 'paused';
  return 'offline';
}

/** One line on how a driver is and how far, for their sheet. */
export function driverStatusLine(
  freshness: PartnerFreshness,
  lastSeenLabel: string | null,
  distance: string | null
): string {
  if (freshness === 'none') return 'Waiting for their location';
  const seen = lastSeenLabel ?? 'last seen a while ago';
  if (freshness === 'offline') return `Offline · ${seen}`;
  const state =
    freshness === 'live' ? 'Live' : seen.charAt(0).toUpperCase() + seen.slice(1);
  return distance ? `${state} · ${distance} away` : state;
}

/** Puck is shown only while the fix is at most PARTNER_OFFLINE old. */
export function partnerPuckVisible(
  hasLocation: boolean,
  lastFixAt: number | null | undefined,
  now: number
): boolean {
  return hasLocation && partnerFreshness(lastFixAt, now) !== 'offline' &&
    partnerFreshness(lastFixAt, now) !== 'none';
}

// ── Fetched-for tag (audit D4) ──────────────────────────────────────

export interface FetchedFor {
  mode: 'meet' | 'theirs';
  /** Destination the journey was fetched for; null = partner is it. */
  destLat: number | null;
  destLng: number | null;
  /** Partner grid cell the journey targets. */
  partnerCell: string;
  /** Origin the journey starts from (me for meet, partner theirs). */
  origin: LatLng;
  partner: LatLng;
  /** Resolution time (not request start) — throttle stamps here. */
  fetchedAt: number;
}

export function partnerCellOf(coord: LatLng): string {
  const r = roundToPartnerGrid(coord);
  return `${r.latitude.toFixed(3)},${r.longitude.toFixed(3)}`;
}

export function makeFetchedFor(args: {
  mode: 'meet' | 'theirs';
  origin: LatLng;
  partner: LatLng;
  destination: DestinationLike | null;
  fetchedAt: number;
}): FetchedFor {
  return {
    mode: args.mode,
    destLat: args.destination?.lat ?? null,
    destLng: args.destination?.lng ?? null,
    partnerCell: partnerCellOf(args.partner),
    origin: { ...args.origin },
    partner: { ...args.partner },
    fetchedAt: args.fetchedAt,
  };
}

/**
 * A fetched journey may only be LABELLED with the destination it was
 * fetched for. Any destination set/change/clear makes the tag stale:
 * the UI must say "Updating…" (or nothing), never the old numbers
 * under the new destination (or vice versa).
 */
export function tagMatchesDestination(
  tag: FetchedFor | null | undefined,
  destination: DestinationLike | null
): boolean {
  if (!tag) return false;
  return tag.destLat === (destination?.lat ?? null) &&
    tag.destLng === (destination?.lng ?? null);
}

// ── Fetch decision (throttle + trailing edge, audit D6) ────────────

export type FetchDecision =
  | { action: 'fetch'; reason: 'initial' | 'destination' | 'moved' | 'forced' | 'retry' }
  | { action: 'wait'; retryInMs: number }
  | { action: 'skip' };

export function decidePartnerRouteFetch(args: {
  mode: 'meet' | 'theirs';
  last: FetchedFor | null;
  me: LatLng | null;
  partner: LatLng;
  destination: DestinationLike | null;
  now: number;
  force?: boolean;
  /** My fix accuracy; a coarse jump must not refetch (case #30). */
  myAccuracyMeters?: number | null;
}): FetchDecision {
  const { mode, last, me, partner, destination, now } = args;
  if (args.force) return { action: 'fetch', reason: 'forced' };
  if (!last) return { action: 'fetch', reason: 'initial' };
  if (!tagMatchesDestination(last, destination)) {
    // Destination set/change/clear always retargets immediately —
    // the old journey is mislabelled from this instant (D4).
    return { action: 'fetch', reason: 'destination' };
  }
  const band = nearBand(me != null ? distanceMeters(me, partner) : null);
  const partnerMoved =
    distanceMeters(last.partner, partner) >= band.partnerMoveMeters;
  const meMoved =
    mode === 'meet' && me != null &&
    distanceMeters(last.origin, me) >= band.myMoveMeters;
  if (!partnerMoved && !meMoved) return { action: 'skip' };
  if (
    meMoved && !partnerMoved &&
    typeof args.myAccuracyMeters === 'number' &&
    args.myAccuracyMeters > COARSE_ORIGIN_ACCURACY_METERS
  ) {
    // Only evidence of movement is a coarse cell-tower jump: wait
    // for a trustworthy fix instead of routing from the wrong place.
    return { action: 'skip' };
  }
  const sinceFetch = now - last.fetchedAt;
  if (sinceFetch < band.throttleMs) {
    // Trailing edge: the caller schedules a refetch for when the
    // throttle expires, so movement-then-stop still catches up.
    return { action: 'wait', retryInMs: band.throttleMs - sinceFetch };
  }
  return { action: 'fetch', reason: 'moved' };
}

/** Auto-retry backoff after a failed fetch (audit D2). */
export function retryDelayMs(consecutiveFailures: number): number {
  const steps = [5_000, 10_000, 20_000, 30_000];
  const idx = Math.min(Math.max(consecutiveFailures, 1), steps.length) - 1;
  return steps[idx];
}

// ── Entry gate (audit D7) ───────────────────────────────────────────

export type MeetEntryBlock =
  | 'no-partner-fix'
  | 'no-my-fix'
  | 'partner-offline'
  | 'partner-stale'
  | null;

export function meetEntryBlock(args: {
  partnerLocation: LatLng | null;
  myLocation: LatLng | null;
  partnerLastFixAt: number | null;
  now: number;
}): MeetEntryBlock {
  if (!args.partnerLocation) return 'no-partner-fix';
  const fresh = partnerFreshness(args.partnerLastFixAt, args.now);
  if (fresh === 'offline' || fresh === 'none') return 'partner-offline';
  if (!args.myLocation) return 'no-my-fix';
  if (fresh === 'paused') return 'partner-stale';
  return null;
}

// ── Journey target (meet / their route) ─────────────────────────────

/** How long a restored journey waits for its driver to load. */
const JOURNEY_TARGET_GRACE_MS = 30_000;

export type JourneyTargetState = 'ok' | 'waiting' | 'reselect' | 'left' | 'offline';

/**
 * A journey belongs to one driver. When they leave, the selection
 * falls back to somebody else; the journey must end then, never
 * quietly lead to a different person.
 *   waiting  — restored after a restart, roster not loaded yet
 *   reselect — still in the drive, but not the one selected
 */
export function journeyTargetState(args: {
  targetId: string | null;
  /** The target was the selected driver at some point in this journey. */
  targetSeen: boolean;
  currentId: string | null;
  rosterIds: readonly string[];
  freshness: PartnerFreshness;
  msInMode: number;
}): JourneyTargetState {
  const { targetId, currentId } = args;
  const inGrace = args.msInMode <= JOURNEY_TARGET_GRACE_MS;
  if (currentId === null) {
    if (args.freshness === 'offline') return 'offline';
    return inGrace ? 'waiting' : 'offline';
  }
  if (targetId !== null && targetId !== currentId) {
    if (args.rosterIds.includes(targetId)) return 'reselect';
    return args.targetSeen || !inGrace ? 'left' : 'waiting';
  }
  return args.freshness === 'offline' ? 'offline' : 'ok';
}

// ── Arrival / met latch (audit D8) ──────────────────────────────────

export interface ArrivalLatch {
  /** Feed the smoothed partner distance; returns latched state. */
  push: (distanceMeters: number | null, now: number) => boolean;
  readonly met: boolean;
  reset: () => void;
}

export function createArrivalLatch(): ArrivalLatch {
  let met = false;
  let insideSince: number | null = null;
  return {
    push(distance, now) {
      if (distance == null || !isFinite(distance)) {
        insideSince = null;
        return met;
      }
      if (met) {
        if (distance > TOGETHER_RELEASE_METERS) {
          met = false;
          insideSince = null;
        }
        return met;
      }
      if (distance <= TOGETHER_METERS) {
        if (insideSince == null) insideSince = now;
        if (now - insideSince >= TOGETHER_SUSTAIN_MS) met = true;
      } else {
        insideSince = null;
      }
      return met;
    },
    get met() {
      return met;
    },
    reset() {
      met = false;
      insideSince = null;
    },
  };
}

// ── Navigation consequences of journey changes (audit D1/D4) ───────

export type NavConsequence = 'continue' | 'retarget' | 'stop';

/**
 * Destination set/change/clear from ANY source (me, partner,
 * reconcile) while navigating. Meet navigation retargets (via the
 * partner, or to the partner when cleared); direct navigation
 * retargets on set/change and stops on clear — exactly like a local
 * clear always did. Guidance pauses until the new journey's tag
 * matches (the screen enforces that), so HUD/voice never guide
 * along a journey to a destination that no longer exists.
 */
export function navAfterDestinationChange(args: {
  isNavigating: boolean;
  mode: PartnerMapMode;
  nextDestination: DestinationLike | null;
}): NavConsequence {
  if (!args.isNavigating) return 'continue';
  if (args.mode === 'meet') return 'retarget';
  return args.nextDestination ? 'retarget' : 'stop';
}

/** Leaving meet/theirs while navigating. */
export function navAfterModeExit(args: {
  isNavigating: boolean;
  exitingMode: PartnerMapMode;
  hasDestination: boolean;
}): NavConsequence {
  if (!args.isNavigating || args.exitingMode !== 'meet') return 'continue';
  // Meet was the journey: with a destination, guidance retargets to
  // the direct route; without one there is nothing left to guide to.
  return args.hasDestination ? 'retarget' : 'stop';
}

// ── Android back unwinding (audit D9) ───────────────────────────────

export type BackAction =
  | 'close-end-confirm'
  | 'close-panel'
  | 'exit-partner-mode'
  | 'minimise-nav'
  | 'drive-tab'
  | 'open-end-confirm';

export function resolveBackAction(args: {
  endConfirmOpen: boolean;
  panelOpen: boolean;
  mode: PartnerMapMode;
  isNavigating: boolean;
  navMinimized: boolean;
  activeTab: 'drive' | 'music';
}): BackAction {
  if (args.endConfirmOpen) return 'close-end-confirm';
  if (args.panelOpen) return 'close-panel';
  if (args.mode !== 'none') return 'exit-partner-mode';
  if (args.isNavigating && !args.navMinimized) return 'minimise-nav';
  if (args.activeTab === 'music') return 'drive-tab';
  return 'open-end-confirm';
}

// ── External maps (audit D11) ───────────────────────────────────────

/**
 * External-maps URL for the current journey. The partner's EXACT
 * coordinates never leave the phone: any partner point in the URL
 * is rounded to the PR #27 grid. In meet mode with a destination
 * the partner rides as a waypoint (Google dir API — Apple Maps has
 * no waypoint parameter, so meet+destination uses the Google URL on
 * both platforms rather than silently dropping the stop).
 */
export function externalMapsUrl(args: {
  platform: string;
  mode: PartnerMapMode;
  destination: DestinationLike | null;
  partnerLocation: LatLng | null;
}): string | null {
  const { platform, mode, destination, partnerLocation } = args;
  const roundedPartner = partnerLocation
    ? roundToPartnerGrid(partnerLocation)
    : null;
  const partnerParam = roundedPartner
    ? `${roundedPartner.latitude},${roundedPartner.longitude}`
    : null;

  if (mode === 'meet' && destination && partnerParam) {
    return (
      `https://www.google.com/maps/dir/?api=1` +
      `&destination=${destination.lat},${destination.lng}` +
      `&waypoints=${partnerParam}&travelmode=driving`
    );
  }
  if (mode === 'meet' && !destination && partnerParam) {
    return platform === 'ios'
      ? `http://maps.apple.com/?daddr=${partnerParam}&dirflg=d`
      : `https://www.google.com/maps/dir/?api=1&destination=${partnerParam}&travelmode=driving`;
  }
  if (destination) {
    return platform === 'ios'
      ? `http://maps.apple.com/?daddr=${destination.lat},${destination.lng}&dirflg=d`
      : `https://www.google.com/maps/dir/?api=1&destination=${destination.lat},${destination.lng}&travelmode=driving`;
  }
  if (partnerParam) {
    // No destination, not in meet: partner is the only target —
    // still rounded, never exact.
    return platform === 'ios'
      ? `http://maps.apple.com/?daddr=${partnerParam}&dirflg=d`
      : `https://www.google.com/maps/dir/?api=1&destination=${partnerParam}&travelmode=driving`;
  }
  return null;
}

// ── Chip copy (one builder; numbers only from a matching tag) ──────

export type PartnerRouteStatus =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'error'
  | 'stale'
  | 'together';

export function meetChipText(args: {
  partnerName: string;
  status: PartnerRouteStatus;
  /** Route numbers; only quoted when `tagCurrent` is true. */
  durationSeconds: number | null;
  distanceMeters: number | null;
  detourSeconds: number | null;
  hasDestination: boolean;
  tagCurrent: boolean;
  lastSeenLabel: string | null;
}): string {
  const name = args.partnerName;
  if (args.status === 'together') return `Together with ${name}`;
  if (args.status === 'stale') {
    return args.lastSeenLabel
      ? `${name} ${args.lastSeenLabel} — route paused`
      : `Waiting for ${name}'s location — route paused`;
  }
  if (args.status === 'error') {
    return `Route to ${name} unavailable — tap to retry`;
  }
  if (!args.tagCurrent || args.durationSeconds == null) {
    return args.status === 'loading'
      ? `Loading route to ${name}…`
      : `Updating route to ${name}…`;
  }
  const mins = Math.max(1, Math.round(args.durationSeconds / 60));
  if (args.hasDestination) {
    const detour =
      args.detourSeconds != null && args.detourSeconds >= 60
        ? ` (+${Math.round(args.detourSeconds / 60)} min detour)`
        : '';
    const km =
      args.distanceMeters != null
        ? ` · ${(args.distanceMeters / 1000).toFixed(1)} km`
        : '';
    return `Via ${name} · total ${mins} min${km}${detour}`;
  }
  const km =
    args.distanceMeters != null
      ? ` · ${(args.distanceMeters / 1000).toFixed(1)} km away`
      : '';
  return `Meeting ${name} · ${mins} min${km}`;
}

export function theirsChipText(args: {
  partnerName: string;
  status: PartnerRouteStatus;
  durationSeconds: number | null;
  distanceMeters: number | null;
  tagCurrent: boolean;
  lastSeenLabel: string | null;
}): string {
  const name = args.partnerName;
  if (args.status === 'stale') {
    return args.lastSeenLabel
      ? `Viewing ${name}'s route · ${args.lastSeenLabel} — paused`
      : `Viewing ${name}'s route · waiting for location — paused`;
  }
  if (args.status === 'error') {
    return `Viewing ${name}'s route unavailable — tap to retry`;
  }
  if (!args.tagCurrent || args.durationSeconds == null) {
    return args.status === 'loading'
      ? `Viewing ${name}'s route · loading…`
      : `Viewing ${name}'s route · updating…`;
  }
  const mins = Math.max(1, Math.round(args.durationSeconds / 60));
  const km =
    args.distanceMeters != null
      ? ` · ${(args.distanceMeters / 1000).toFixed(1)} km`
      : '';
  return `Viewing ${name}'s route · ${mins} min${km}`;
}

// ── View-only theirs (hardening plan §5, PR-5) ──────────────────────
//
// Their-route is a VIEW, never a switch: looking at the partner's
// route must not let one tap start/adopt it. The screen derives
// every mode-dependent control from this one policy so the matrix
// is testable without rendering:
//   none   — my direct journey: alternatives + Start live.
//   theirs — view-only: alternatives hidden, route taps toast,
//            Start relabels to exit-the-view-first (one tap exits,
//            a second, deliberate tap starts mine). Meet stays
//            actionable — it is the way to act on what you see.
//            Already navigating my own route? Expand stays live;
//            viewing theirs never interrupts guidance.
//   meet   — my actionable journey via/to the partner: Start live,
//            alternatives hidden (meet IS the journey).

export type StartButtonAction = 'start' | 'expand' | 'exit-view-to-start';
export type RouteTapAction = 'select' | 'view-only-toast' | 'ignore';

export interface PartnerModeControls {
  viewOnly: boolean;
  alternativesVisible: boolean;
  startButton: StartButtonAction;
  routeTap: RouteTapAction;
  /** Meet entry stays reachable from every mode (incl. theirs). */
  meetActionable: boolean;
  /** Exiting the mode restores the direct journey controls. */
  exitRestoresDirect: boolean;
}

export function partnerModeControls(
  mode: PartnerMapMode,
  isNavigating: boolean = false
): PartnerModeControls {
  switch (mode) {
    case 'theirs':
      return {
        viewOnly: true,
        alternativesVisible: false,
        startButton: isNavigating ? 'expand' : 'exit-view-to-start',
        routeTap: 'view-only-toast',
        meetActionable: true,
        exitRestoresDirect: true,
      };
    case 'meet':
      return {
        viewOnly: false,
        alternativesVisible: false,
        startButton: isNavigating ? 'expand' : 'start',
        routeTap: 'ignore',
        meetActionable: true,
        exitRestoresDirect: true,
      };
    default:
      return {
        viewOnly: false,
        alternativesVisible: true,
        startButton: isNavigating ? 'expand' : 'start',
        routeTap: 'select',
        meetActionable: true,
        exitRestoresDirect: false,
      };
  }
}

/** Banner copy shown while viewing the partner's route. */
export function theirsViewBannerText(partnerName: string): string {
  return `Viewing ${partnerName}'s route — view only. Your route hasn't changed.`;
}

/** Toast for an inert route tap / blocked start in theirs view. */
export function theirsViewOnlyToast(partnerName: string): {
  title: string;
  message: string;
} {
  return {
    title: `Viewing ${partnerName}'s route`,
    message: 'View only — exit the view to choose or start your own route.',
  };
}

// ── Persisted journey intent (audit D14) ────────────────────────────

export interface JourneyIntent {
  // v2 (group drives) adds targetParticipantId: which member the
  // meet/theirs journey is aimed at. v1 intents still parse — the
  // target is simply the legacy partner, as before.
  version: 1 | 2;
  sessionId: string;
  mode: PartnerMapMode;
  isNavigating: boolean;
  navMinimized: boolean;
  savedAt: number;
  targetParticipantId?: string | null;
}

export function parseJourneyIntent(
  raw: string | null | undefined,
  sessionId: string | null | undefined
): JourneyIntent | null {
  if (!raw || !sessionId) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<JourneyIntent>;
    if (
      (parsed.version !== 1 && parsed.version !== 2) ||
      parsed.sessionId !== sessionId ||
      (parsed.mode !== 'none' && parsed.mode !== 'theirs' && parsed.mode !== 'meet') ||
      typeof parsed.isNavigating !== 'boolean' ||
      typeof parsed.navMinimized !== 'boolean'
    ) {
      return null;
    }
    return {
      ...(parsed as JourneyIntent),
      // A malformed target never resurrects a journey aimed at a
      // stranger: anything but a non-empty string reads as legacy.
      targetParticipantId:
        typeof parsed.targetParticipantId === 'string' &&
        parsed.targetParticipantId.length > 0
          ? parsed.targetParticipantId
          : null,
    };
  } catch {
    return null;
  }
}

