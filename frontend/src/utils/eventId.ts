import * as Crypto from 'expo-crypto';

/**
 * Idempotency key for one broadcast intent (PR-4).
 *
 * `Date.now()`-based ids collide when two intents fire inside the
 * same millisecond (double-tap, set→clear, proposal+decision): the
 * receiver's duplicate filter then drops the SECOND, different
 * event as if it were a re-delivery. A UUID per intent makes
 * "same event delivered twice" (same id, deduped) distinguishable
 * from "two events" (different ids, both applied). Retries of one
 * intent must reuse the id minted for it.
 */
export function newEventId(prefix: string): string {
  return `${prefix}-${Crypto.randomUUID()}`;
}
