/**
 * networkResilience.ts — low-network policy in one pure module (PR #40).
 *
 * Device evidence (2026-12-16): on a weak connection the Music tab
 * froze (could not scroll), and paired playback failed on one side
 * while the partner was fine. The audit found the causes were not
 * one bug but a class: unbounded/over-long timeouts (authFetch 30s
 * default, receiver prepare 25s ×2), no receiver-side handshake
 * watchdog (a lost music_start_at left a prepared track silent
 * forever), heartbeat requests stacking every 20s with no in-flight
 * guard, and a dispatch storm (GPS + partner fix + 1s position poll
 * + 1s tick) re-rendering two ~3–4k-line screens through one context.
 *
 * This module holds the pure decisions so they are behaviourally
 * testable without React Native:
 * - TIMEOUT_BUDGETS_MS: every network path's hard budget.
 * - backoffMs / heartbeatDelayMs: jittered exponential backoff.
 * - CircuitBreaker: fail fast after repeated transport failures so
 *   a dead link serves cache/stale instead of queueing 7s stalls.
 * - OfflineQueue: bounded, expiring, deduped queue (vibes).
 * - handshakeFallback: when a prepared receiver stops waiting for
 *   music_start_at and plays locally (ticks resync it later).
 * - coalescing predicates: position/location updates that change
 *   nothing visible must not re-render the whole app.
 */

export type ConnectionQuality = 'live' | 'weak' | 'offline';

/** Hard timeout budget per network path. Nothing may exceed these. */
export const TIMEOUT_BUDGETS_MS = {
  /** Default authenticated backend call (was 30s — a dead link held
   *  UI-adjacent promises for half a minute). */
  authFetchDefault: 12_000,
  /** 401 re-auth retry leg. */
  authFetchRetry: 10_000,
  heartbeat: 8_000,
  clockSample: 4_000,
  musicStatePersist: 6_000,
  sessionJoin: 12_000,
  sessionCreate: 12_000,
  musicBackendGet: 7_000,
  routing: 8_500,
  geocoding: 6_000,
} as const;

/** Exponential backoff with full jitter, capped. */
export function backoffMs(
  attempt: number,
  baseMs = 500,
  capMs = 30_000,
  rand: () => number = Math.random
): number {
  const ceiling = Math.min(baseMs * 2 ** Math.max(0, attempt), capMs);
  return Math.round(ceiling * (0.5 + rand() * 0.5));
}

/**
 * Heartbeat cadence: 20s healthy (convergence backstop), backing
 * off on consecutive failures so a dead link is probed at most
 * every ~60s instead of stacking 30s requests every 20s.
 */
/**
 * Persisted partner-location poll gate (HARDEN-2 S1). The heartbeat
 * reads the partner's session_locations row as the fallback for lost
 * realtime broadcasts. While broadcasts are arriving (healthy drives:
 * at least every CADENCE_CEILING_MS = 15s) that SELECT can never
 * change anything, so skip it. Uses LOCAL receipt time, never the
 * partner's fix timestamp (a skewed partner clock must not be able to
 * suppress the fallback). A clock that went backwards polls.
 */
export const PERSISTED_POLL_SKIP_FRESH_MS = 25_000;

export function shouldPollPersistedPartnerLocation(
  nowMs: number,
  lastBroadcastRxAtMs: number
): boolean {
  if (!(lastBroadcastRxAtMs > 0) || nowMs < lastBroadcastRxAtMs) return true;
  return nowMs - lastBroadcastRxAtMs >= PERSISTED_POLL_SKIP_FRESH_MS;
}

/**
 * Group drives: which members need their stored position read. One
 * shared receipt time let any broadcasting member hide the fact that
 * another had gone silent, whose stored position was then never read.
 */
export function membersNeedingStoredFix(
  memberIds: readonly string[],
  receivedAtMs: ReadonlyMap<string, number>,
  nowMs: number
): string[] {
  return memberIds.filter((id) =>
    shouldPollPersistedPartnerLocation(nowMs, receivedAtMs.get(id) ?? 0)
  );
}

export function heartbeatDelayMs(
  consecutiveFailures: number,
  rand: () => number = Math.random
): number {
  if (consecutiveFailures <= 0) return 20_000;
  return Math.min(20_000 + backoffMs(consecutiveFailures, 5_000, 40_000, rand), 60_000);
}

/** Music tick cadence by connection quality (authority → receiver). */
export function tickIntervalMs(quality: ConnectionQuality): number {
  return quality === 'live' ? 1_000 : 2_500;
}

/**
 * Circuit breaker for idempotent backend GETs. After `threshold`
 * consecutive transport failures the circuit opens for `openMs`;
 * callers fail fast (and serve cache/stale) instead of each paying
 * a full timeout+retry on a link that is demonstrably down. A
 * success — or the open window expiring (half-open probe) — closes
 * it. Deterministic with an injected clock for tests.
 */
export class CircuitBreaker {
  private failures = 0;
  private openedAtMs: number | null = null;

  constructor(
    private readonly threshold = 3,
    private readonly openMs = 15_000,
    private readonly now: () => number = Date.now
  ) {}

  /** True when the caller should fail fast instead of fetching. */
  isOpen(): boolean {
    if (this.openedAtMs == null) return false;
    if (this.now() - this.openedAtMs >= this.openMs) {
      // Half-open: allow one probe through.
      this.openedAtMs = null;
      this.failures = this.threshold - 1;
      return false;
    }
    return true;
  }

  recordSuccess(): void {
    this.failures = 0;
    this.openedAtMs = null;
  }

  recordFailure(): void {
    this.failures += 1;
    if (this.failures >= this.threshold) {
      this.openedAtMs = this.now();
    }
  }

  get failureCount(): number {
    return this.failures;
  }
}

export interface QueuedAction<T> {
  key: string;
  payload: T;
  enqueuedAtMs: number;
}

/**
 * Bounded offline queue for fire-and-forget actions (vibes): dedupe
 * by key (latest wins), expire after ttlMs (a vibe delivered five
 * minutes late is noise, not signal), cap size (oldest dropped).
 */
export class OfflineQueue<T> {
  private items: QueuedAction<T>[] = [];

  constructor(
    private readonly maxSize = 8,
    private readonly ttlMs = 60_000
  ) {}

  enqueue(key: string, payload: T, nowMs: number): void {
    this.items = this.items.filter((i) => i.key !== key);
    this.items.push({ key, payload, enqueuedAtMs: nowMs });
    while (this.items.length > this.maxSize) this.items.shift();
  }

  /**
   * Put back an item whose delivery failed during a flush, keeping its
   * ORIGINAL enqueue time (the TTL still bounds total lateness). A
   * newer item with the same key queued meanwhile wins: the failed
   * one is dropped instead of overwriting it.
   */
  requeue(item: QueuedAction<T>, nowMs: number): void {
    if (nowMs - item.enqueuedAtMs > this.ttlMs) return;
    if (this.items.some((i) => i.key === item.key)) return;
    this.items.push(item);
    this.items.sort((a, b) => a.enqueuedAtMs - b.enqueuedAtMs);
    while (this.items.length > this.maxSize) this.items.shift();
  }

  /** Remove and return everything still fresh; expired items drop. */
  drain(nowMs: number): QueuedAction<T>[] {
    const fresh = this.items.filter((i) => nowMs - i.enqueuedAtMs <= this.ttlMs);
    this.items = [];
    return fresh;
  }

  /** Discard all queued items (e.g. on session end or unmount). */
  clear(): void {
    this.items = [];
  }

  get size(): number {
    return this.items.length;
  }
}

/**
 * Receiver handshake watchdog decision. A prepared receiver that
 * sent music_ready waits for music_start_at; on a weak link either
 * broadcast can be lost, and the old code waited forever (prepared,
 * silent, 'syncing'). Policy: re-send music_ready once halfway
 * (covers a lost ready), then start locally at the budget and let
 * the authority's ticks resync (covers a lost start_at). The
 * sender's own 8s solo fallback means both sides end up playing.
 */
export function handshakeWatchdogMs(quality: ConnectionQuality): {
  resendReadyAtMs: number;
  localStartAtMs: number;
} {
  return quality === 'live'
    ? { resendReadyAtMs: 4_000, localStartAtMs: 9_000 }
    : { resendReadyAtMs: 5_000, localStartAtMs: 12_000 };
}

/**
 * Position coalescing: the scrubber displays whole seconds, so a
 * position update that does not cross a 500ms boundary (and does
 * not change duration) changes nothing visible — dispatching it
 * re-renders every context consumer for nothing. Seeks/pauses move
 * position by far more than the quantum and always pass.
 */
export function positionUpdateIsNoop(
  prevPositionMs: number,
  prevDurationMs: number,
  nextPositionMs: number,
  nextDurationMs: number | undefined
): boolean {
  if (nextDurationMs != null && nextDurationMs !== prevDurationMs) return false;
  return Math.floor(prevPositionMs / 500) === Math.floor(nextPositionMs / 500);
}

const EARTH_RADIUS_M = 6_371_000;
export function approxDistanceMeters(
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number }
): number {
  const dLat = ((b.latitude - a.latitude) * Math.PI) / 180;
  const dLng = ((b.longitude - a.longitude) * Math.PI) / 180;
  const lat1 = (a.latitude * Math.PI) / 180;
  const lat2 = (b.latitude * Math.PI) / 180;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Location coalescing: a fix that moved <3m from the stored one
 * within 2s is GPS jitter, not travel — skip the dispatch (the
 * smoother already absorbed it for proximity). Heading swings
 * >15° still pass (camera bearing), as does any fix after 2s
 * (freshness/staleness truth must keep advancing).
 */
export function locationUpdateIsNoop(
  prev: { latitude: number; longitude: number; heading?: number | null; updatedAtMs?: number } | null,
  next: { latitude: number; longitude: number; heading?: number | null },
  nowMs: number
): boolean {
  if (!prev) return false;
  if (prev.updatedAtMs != null && nowMs - prev.updatedAtMs >= 2_000) return false;
  if (approxDistanceMeters(prev, next) >= 3) return false;
  const prevHeading = prev.heading;
  const nextHeading = next.heading;
  if (
    typeof prevHeading === 'number' &&
    typeof nextHeading === 'number' &&
    prevHeading >= 0 &&
    nextHeading >= 0
  ) {
    const diff = Math.abs(((nextHeading - prevHeading + 540) % 360) - 180);
    if (diff > 15) return false;
  }
  return true;
}
