/**
 * sessionRateLimit.ts — pure rate-bucket constants/keys for
 * session routes (no imports, unit-tested directly).
 *
 * Phase 2 adds a per-SESSION bucket on top of the per-user
 * sessionLimiter: with up to 5 members, one drive's mutating
 * actions (destination, proposals, music-state, decision, leave,
 * end, lock, rotate) are bounded as a group, so five clients —
 * or one modified client rotating accounts inside a session it
 * belongs to — cannot churn shared state unboundedly. Heartbeat
 * and reads are deliberately NOT in this bucket: 5 members
 * heartbeating every 20s plus roster polls must never trip it.
 */

/** Join attempts per minute per IP (was 15 at 2 drivers). */
export const JOIN_ATTEMPTS_PER_MINUTE = 30;

export const SESSION_ACTION_RATE = {
  windowMs: 60 * 1000,
  // 120 mutating actions/min for the whole group: far above
  // 5 humans tapping destination/music/proposal controls, far
  // below shared-state churn abuse.
  max: 120,
} as const;

/**
 * Bucket key for the per-session limiter. Keyed by session id
 * alone (the group shares one budget); falls back to the user /
 * IP when no session id is present so the limiter still bounds
 * malformed requests instead of collapsing them into one bucket.
 */
export function sessionActionKey(input: {
  sessionId?: unknown;
  userId?: unknown;
  ip?: unknown;
}): string {
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId : '';
  if (sessionId) return `session:${sessionId}`;
  const userId = typeof input.userId === 'string' ? input.userId : '';
  if (userId) return `user:${userId}`;
  const ip = typeof input.ip === 'string' ? input.ip : '';
  return `ip:${ip || 'unknown'}`;
}
