/**
 * fixGate.ts — decides whether another driver's position fix is new,
 * and at what time it counts (pure).
 *
 * Fix times come from the sender's phone clock. A clock running ahead
 * used to push the freshness watermark into the future: the driver
 * then looked "live" long after going silent, and every correct fix
 * after it lost against that watermark. Fixes also arrive late or out
 * of order. One gate per sender, shared by live broadcasts and
 * stored rows:
 *  - a time ahead of now counts as "now", and only once per fix;
 *  - anything not newer than the last accepted fix is dropped;
 *  - a sender whose clock was set back is followed again after a few
 *    consecutive live fixes, instead of freezing until it catches up.
 */

export interface FixGateState {
  /** Effective time (this phone's clock) of the newest accepted fix. */
  fixAt: number;
  /** The same fix's time as the sender stated it. */
  rawAt: number;
  /** Added to the sender's clock after it was seen to jump back. */
  offsetMs: number;
  /** Consecutive live fixes older than the watermark. */
  behind: { count: number; rawAt: number } | null;
}

export type FixGates = Map<string, FixGateState>;

const REANCHOR_AFTER = 3;

/**
 * Effective time of a usable fix, or null when it must be ignored.
 * `live` is a broadcast; a stored row can be re-read any number of
 * times, so it never counts as evidence of a changed clock.
 */
export function admitFix(
  gates: FixGates,
  senderId: string,
  statedAt: unknown,
  nowMs: number,
  live: boolean
): number | null {
  const prev = gates.get(senderId);
  // No usable time (older apps, damaged row): receipt time stands in.
  if (typeof statedAt !== 'number' || !isFinite(statedAt)) {
    gates.set(senderId, {
      fixAt: nowMs,
      rawAt: prev?.rawAt ?? -Infinity,
      offsetMs: prev?.offsetMs ?? 0,
      behind: null,
    });
    return nowMs;
  }
  if (!prev) {
    const fixAt = Math.min(statedAt, nowMs);
    gates.set(senderId, { fixAt, rawAt: statedAt, offsetMs: 0, behind: null });
    return fixAt;
  }

  const at = statedAt + prev.offsetMs;
  const ahead = at > nowMs;
  if (ahead ? statedAt > prev.rawAt : at > prev.fixAt) {
    // Several clamped fixes can land in one burst: keep them ordered.
    const fixAt = ahead ? Math.max(nowMs, prev.fixAt + 1) : at;
    gates.set(senderId, { ...prev, fixAt, rawAt: statedAt, behind: null });
    return fixAt;
  }
  // The same stored row again: it may still seed a marker that has
  // no position yet, but keeps its original time (never fresher).
  if (!live) return statedAt === prev.rawAt ? prev.fixAt : null;

  const streak =
    prev.behind && statedAt > prev.behind.rawAt
      ? { count: prev.behind.count + 1, rawAt: statedAt }
      : { count: 1, rawAt: statedAt };
  if (streak.count < REANCHOR_AFTER) {
    gates.set(senderId, { ...prev, behind: streak });
    return null;
  }
  const fixAt = Math.max(nowMs, prev.fixAt + 1);
  gates.set(senderId, {
    fixAt,
    rawAt: statedAt,
    offsetMs: nowMs - statedAt,
    behind: null,
  });
  return fixAt;
}
