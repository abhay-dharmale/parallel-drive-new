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

/**
 * Send side: a double tap sends once, but a different vibe (or the
 * same one to someone else) is a new message and always goes out.
 */
export interface VibeRepeatGuard {
  isRepeat(emoji: string, targetUserId: string | null, nowMs: number): boolean;
  sent(emoji: string, targetUserId: string | null, nowMs: number): void;
  failed(emoji: string, targetUserId: string | null): void;
}

export function createVibeRepeatGuard(windowMs = 2000): VibeRepeatGuard {
  const sentAt = new Map<string, number>();
  const keyOf = (emoji: string, target: string | null) => `${emoji}|${target ?? ''}`;
  return {
    isRepeat(emoji, targetUserId, nowMs) {
      const at = sentAt.get(keyOf(emoji, targetUserId));
      return at !== undefined && nowMs - at < windowMs;
    },
    sent(emoji, targetUserId, nowMs) {
      for (const [key, at] of sentAt) if (nowMs - at >= windowMs) sentAt.delete(key);
      sentAt.set(keyOf(emoji, targetUserId), nowMs);
    },
    failed(emoji, targetUserId) {
      sentAt.delete(keyOf(emoji, targetUserId));
    },
  };
}
