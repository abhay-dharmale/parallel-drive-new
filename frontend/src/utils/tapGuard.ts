/**
 * tapGuard.ts — shared double-tap / in-flight guard (PR-4).
 *
 * One pattern for every primary control that used to fire twice on a
 * double-tap (duplicate sessions, proposals, invites, broadcasts):
 *
 * - In-flight: `tryAcquire(key)` succeeds once until `release(key)`
 *   — for async work (create drive, destination save, song load,
 *   transport). Keyed, so a different song/route is never blocked by
 *   an unrelated in-flight tap.
 * - Cooldown: `tryAcquire(key, now, cooldownMs)` succeeds once, then
 *   blocks re-taps for the window — for synchronous toggles where
 *   the second tap would undo the first (meet/theirs flip, layers
 *   cycle, recenter) or re-broadcast it (route proposal).
 * - Latch: acquire with no cooldown and never release — one-shot
 *   decisions (accept/decline a specific proposal/invite) where the
 *   first tap wins even if the second lands before re-render.
 *
 * Pure and clock-injected so the semantics are unit-testable; the
 * React wrapper (hooks/useTapGuard) adds busy state for disabled
 * visuals. No timers, no renders, O(1) per tap: zero steady-state
 * cost on weak devices/networks.
 */

export interface TapGuard {
  /** True when this tap may proceed; false when it is a duplicate. */
  tryAcquire(key: string, nowMs?: number, cooldownMs?: number): boolean;
  /** End an in-flight acquisition (no-op for unknown keys). */
  release(key: string): void;
  /** Whether `key` is currently in-flight or cooling down. */
  isBusy(key: string, nowMs?: number): boolean;
  /** Drop one key, or every key when omitted. */
  reset(key?: string): void;
}

export function createTapGuard(): TapGuard {
  // key → busy-until timestamp; null = in-flight/latched (no expiry).
  const busyUntil = new Map<string, number | null>();

  const isBusy = (key: string, nowMs: number = Date.now()): boolean => {
    if (!busyUntil.has(key)) return false;
    const until = busyUntil.get(key);
    return until === null || until === undefined || nowMs < until;
  };

  return {
    tryAcquire(key, nowMs = Date.now(), cooldownMs = 0) {
      if (isBusy(key, nowMs)) return false;
      busyUntil.set(key, cooldownMs > 0 ? nowMs + cooldownMs : null);
      return true;
    },
    release(key) {
      busyUntil.delete(key);
    },
    isBusy,
    reset(key) {
      if (key === undefined) busyUntil.clear();
      else busyUntil.delete(key);
    },
  };
}

/**
 * Strictly increasing version for one sender's destination
 * broadcasts. `Date.now()` alone collides when set→clear (or a
 * double-tap) lands inside the same millisecond, and a receiver
 * comparing versions would then drop the newer intent as stale.
 */
export function nextMonotonicVersion(lastVersion: number, nowMs: number): number {
  const last = Number.isFinite(lastVersion) ? lastVersion : 0;
  const now = Number.isFinite(nowMs) ? nowMs : 0;
  return Math.max(now, last + 1);
}

/**
 * Receiver-side destination monotonicity: a broadcast whose version
 * is not newer than the last one accepted FROM THE SAME SENDER is
 * stale (queued flush overtaken by a newer change, duplicate
 * delivery) and must not resurrect an older destination. A missing
 * or malformed version (older builds) is never stale — it is
 * accepted and simply does not advance the watermark.
 */
export function isStaleDestinationVersion(
  incomingVersion: unknown,
  lastSeenVersion: number
): boolean {
  if (typeof incomingVersion !== 'number' || !Number.isFinite(incomingVersion)) {
    return false;
  }
  return lastSeenVersion > 0 && incomingVersion <= lastSeenVersion;
}

/** Advance the receiver watermark; malformed versions never move it. */
export function advanceDestinationVersion(
  lastSeenVersion: number,
  incomingVersion: unknown
): number {
  if (typeof incomingVersion !== 'number' || !Number.isFinite(incomingVersion)) {
    return lastSeenVersion;
  }
  return Math.max(lastSeenVersion, incomingVersion);
}
