/**
 * proEntitlement.ts — pure Pro-entitlement decisions (audit R3-1/R3-2).
 *
 * pro_entitlements is written only by the RevenueCat webhook and read
 * only by the backend. This module holds the decisions that must not
 * drift between the webhook writer and the grant/music readers:
 * what counts as Pro, how a webhook event maps to stored state, and
 * how long a partner grant may run. No I/O here — unit-tested pure.
 */

export interface ProEntitlementRow {
  is_pro: boolean;
  expires_at_ms: number | null;
}

/** Partner grant never runs longer than this without re-verification. */
export const PARTNER_GRANT_MAX_MS = 48 * 60 * 60 * 1000;
/** Webhook event timestamps further ahead than this are clamped. */
export const EVENT_SKEW_CAP_MS = 5 * 60 * 1000;
/** Expiries further ahead than this are rejected as malformed. */
export const MAX_EXPIRY_AHEAD_MS = 2 * 366 * 24 * 60 * 60 * 1000;

/**
 * A stored row is Pro only with a real, future expiry. Null expiry
 * is never permanent Pro (R3-2): there is no lifetime product, so a
 * null expiry means the event carried no access window.
 */
export function rowIsPro(
  row: ProEntitlementRow | null | undefined,
  nowMs: number
): boolean {
  return Boolean(
    row &&
      row.is_pro &&
      typeof row.expires_at_ms === 'number' &&
      Number.isFinite(row.expires_at_ms) &&
      row.expires_at_ms > nowMs
  );
}

/** Grant expiry handed to a partner: real expiry, capped at 48h. */
export function partnerGrantExpiresAtMs(
  row: ProEntitlementRow | null | undefined,
  nowMs: number
): number | null {
  if (!rowIsPro(row, nowMs)) return null;
  return Math.min(row!.expires_at_ms as number, nowMs + PARTNER_GRANT_MAX_MS);
}

/**
 * Server Pro enforcement is live only once payments are: the webhook
 * secret being configured is the switch — RevenueCat or Razorpay
 * (RAZORPAY_WEBHOOK_SECRET) — (or PRO_GATE_ENFORCED=true
 * to force it on staging). Before that there are no Play products,
 * no revenue to protect, and test-unlock builds must keep working —
 * gates stay open and grants report source 'pre-launch'. The moment
 * the secret is set for launch, every gate below fails closed.
 */
export function proGateEnforced(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env.PRO_GATE_ENFORCED === 'true' ||
    Boolean(env.REVENUECAT_WEBHOOK_SECRET) ||
    Boolean(env.RAZORPAY_WEBHOOK_SECRET)
  );
}

// ── Webhook event mapping (R3-2) ────────────────────────────────────

export const GRANTING_EVENTS = new Set([
  'INITIAL_PURCHASE',
  'RENEWAL',
  'NON_RENEWING_PURCHASE',
  'PRODUCT_CHANGE',
  'SUBSCRIPTION_EXTENDED',
  'TEMPORARY_ENTITLEMENT_GRANT',
  'UNCANCELLATION',
]);
// Access continues until expires_at_ms (auto-renew off / billing
// grace / pause at period end): record expiry, readers compare.
export const NEUTRAL_EVENTS = new Set([
  'CANCELLATION',
  'BILLING_ISSUE',
  'SUBSCRIPTION_PAUSED',
]);
// Access ends now regardless of stated expiry.
export const REVOKING_EVENTS = new Set(['EXPIRATION', 'REFUND']);

export function isKnownEntitlementEvent(type: string): boolean {
  return (
    GRANTING_EVENTS.has(type) ||
    NEUTRAL_EVENTS.has(type) ||
    REVOKING_EVENTS.has(type) ||
    type === 'TRANSFER'
  );
}

export interface MappedEntitlementEvent {
  isPro: boolean;
  expiresAtMs: number | null;
  eventAtMs: number;
}

/**
 * Map one webhook event to stored state, or null to ignore it.
 * - Future-dated event timestamps are clamped to now+5min so they
 *   cannot poison the monotonic guard against later real events.
 * - Null/past expiry never grants (no lifetime product exists).
 * - Expiry absurdly far ahead is malformed: ignore the event.
 */
export function mapEntitlementEvent(
  type: string,
  expirationAtMs: unknown,
  eventTimestampMs: unknown,
  nowMs: number
): MappedEntitlementEvent | null {
  if (!isKnownEntitlementEvent(type) || type === 'TRANSFER') return null;
  const expiresAtMs =
    typeof expirationAtMs === 'number' && Number.isFinite(expirationAtMs)
      ? expirationAtMs
      : null;
  if (expiresAtMs !== null && expiresAtMs > nowMs + MAX_EXPIRY_AHEAD_MS) {
    return null;
  }
  const rawEventAtMs =
    typeof eventTimestampMs === 'number' && Number.isFinite(eventTimestampMs)
      ? eventTimestampMs
      : nowMs;
  const eventAtMs = Math.min(rawEventAtMs, nowMs + EVENT_SKEW_CAP_MS);
  const isPro =
    !REVOKING_EVENTS.has(type) &&
    expiresAtMs !== null &&
    expiresAtMs > nowMs;
  return { isPro, expiresAtMs, eventAtMs };
}

/** Clamp any event timestamp (TRANSFER path) the same way. */
export function clampEventAtMs(eventTimestampMs: unknown, nowMs: number): number {
  const raw =
    typeof eventTimestampMs === 'number' && Number.isFinite(eventTimestampMs)
      ? eventTimestampMs
      : nowMs;
  return Math.min(raw, nowMs + EVENT_SKEW_CAP_MS);
}

/** UUID list from a TRANSFER payload field, deduped + lowercased. */
export function transferUserIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const uuidRe =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && uuidRe.test(item.trim())) {
      const id = item.trim().toLowerCase();
      if (!out.includes(id)) out.push(id);
    }
  }
  return out;
}
