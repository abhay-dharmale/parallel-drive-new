/**
 * vibeThrottle.ts — receive-side vibe/quick-message throttle (R3-6).
 *
 * A partner could spam vibes: every message played a sound and
 * dispatched UI while the victim drives. Token bucket: burst of 3,
 * refill 1 per 2s. Excess is dropped silently (no sound, no
 * dispatch). Legit use — a few vibes in a row, then pauses — never
 * notices. Pure + clock-injected for tests.
 */

export interface VibeThrottle {
  /** True when this message may play/dispatch. */
  allow(nowMs: number): boolean;
  reset(): void;
}

export function createVibeThrottle(
  burst = 3,
  refillMs = 2000
): VibeThrottle {
  let tokens = burst;
  let lastRefillMs: number | null = null;
  return {
    allow(nowMs: number): boolean {
      if (lastRefillMs === null) {
        lastRefillMs = nowMs;
      } else if (nowMs > lastRefillMs) {
        const refill = Math.floor((nowMs - lastRefillMs) / refillMs);
        if (refill > 0) {
          tokens = Math.min(burst, tokens + refill);
          lastRefillMs += refill * refillMs;
        }
      }
      if (tokens <= 0) return false;
      tokens -= 1;
      return true;
    },
    reset(): void {
      tokens = burst;
      lastRefillMs = null;
    },
  };
}
