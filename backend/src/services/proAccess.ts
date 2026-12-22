/**
 * proAccess.ts — server-side Pro verification (audit R3-1).
 *
 * The partner broadcast is only a hint; authority lives here. A
 * drive's Pro state is decided from pro_entitlements (webhook-fed)
 * for the two participants — never from anything a client claims.
 * Results are cached in-memory for 60s per user/session so music
 * gates and grant checks add no drive-loop database traffic.
 */

import supabase from './supabaseClient';
import {
  ProEntitlementRow,
  partnerGrantExpiresAtMs,
  proGateEnforced,
  rowIsPro,
} from '../lib/proEntitlement';
import { entitlementHonouredInMode, razorpayEnvironment } from '../lib/razorpay';

const CACHE_TTL_MS = 60 * 1000;
const CACHE_MAX = 2000;

interface CacheEntry<T> {
  value: T;
  atMs: number;
}

const entitlementCache = new Map<string, CacheEntry<ProEntitlementRow | null>>();
const sessionAccessCache = new Map<string, CacheEntry<boolean>>();

function cacheGet<T>(cache: Map<string, CacheEntry<T>>, key: string): T | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.atMs >= CACHE_TTL_MS) {
    cache.delete(key);
    return undefined;
  }
  return hit.value;
}

function cacheSet<T>(cache: Map<string, CacheEntry<T>>, key: string, value: T): void {
  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(key, { value, atMs: Date.now() });
}

async function entitlementRow(
  userId: string,
  opts: { fresh?: boolean } = {}
): Promise<ProEntitlementRow | null> {
  if (!opts.fresh) {
    const cached = cacheGet(entitlementCache, userId);
    if (cached !== undefined) return cached;
  }
  const { data, error } = await supabase
    .from('pro_entitlements')
    .select('is_pro, expires_at_ms, environment')
    .eq('user_id', userId)
    .maybeSingle();
  if (error) {
    // Fail closed, but do not cache the failure: a transient DB
    // error must not lock a paying host out for a full minute.
    console.error('[proAccess] entitlement read failed:', error.message);
    return null;
  }
  const raw = (data as (ProEntitlementRow & { environment?: string | null }) | null) ?? null;
  // A Razorpay test-mode grant (free test UPI) stops counting once the
  // live key is configured: treat it as no entitlement everywhere.
  const row =
    raw && entitlementHonouredInMode(raw.environment, razorpayEnvironment(process.env.RAZORPAY_KEY_ID))
      ? { is_pro: raw.is_pro, expires_at_ms: raw.expires_at_ms }
      : null;
  cacheSet(entitlementCache, userId, row);
  return row;
}

export interface SessionProGrant {
  granted: boolean;
  /** Grant expiry (capped 48h) when granted via a participant. */
  expiresAtMs: number | null;
  source: 'self' | 'partner' | 'pre-launch' | 'none';
  enforced: boolean;
}

/**
 * Pro grant for one participant of one session. Caller has already
 * verified participation; this checks both participants' rows so
 * host-pays/partner-free works whichever side paid.
 */
export async function sessionProGrant(
  session: { creator_id: string; partner_id: string | null; status: string },
  requesterId: string,
  nowMs: number = Date.now()
): Promise<SessionProGrant> {
  const enforced = proGateEnforced();
  if (!enforced) {
    // Payments not live yet (no webhook secret): no revenue to
    // protect, test-unlock builds keep working. See proEntitlement.
    return { granted: true, expiresAtMs: null, source: 'pre-launch', enforced };
  }
  if (session.status !== 'waiting' && session.status !== 'active') {
    return { granted: false, expiresAtMs: null, source: 'none', enforced };
  }
  const partnerId =
    session.creator_id === requesterId ? session.partner_id : session.creator_id;
  const [selfRow, partnerRow] = await Promise.all([
    entitlementRow(requesterId),
    partnerId ? entitlementRow(partnerId) : Promise.resolve(null),
  ]);
  if (rowIsPro(selfRow, nowMs)) {
    return {
      granted: true,
      expiresAtMs: partnerGrantExpiresAtMs(selfRow, nowMs),
      source: 'self',
      enforced,
    };
  }
  const partnerExpiry = partnerGrantExpiresAtMs(partnerRow, nowMs);
  if (partnerExpiry !== null) {
    return { granted: true, expiresAtMs: partnerExpiry, source: 'partner', enforced };
  }
  return { granted: false, expiresAtMs: null, source: 'none', enforced };
}

/**
 * Music-gate check: own Pro, or Pro via any live drive the user is
 * in (host paid). Audius/core never call this. Pre-launch (gate not
 * enforced) returns true so test builds are unaffected.
 */
export async function userHasProAccess(userId: string): Promise<boolean> {
  if (!proGateEnforced()) return true;
  const cached = cacheGet(sessionAccessCache, userId);
  if (cached !== undefined) return cached;

  let allowed = rowIsPro(await entitlementRow(userId), Date.now());
  if (!allowed) {
    const { data: sessions, error } = await supabase
      .from('sessions')
      .select('creator_id, partner_id, status')
      .or(`creator_id.eq.${userId},partner_id.eq.${userId}`)
      .in('status', ['waiting', 'active'])
      .limit(5);
    if (error) {
      console.error('[proAccess] session lookup failed:', error.message);
      return false; // fail closed, uncached
    }
    for (const session of sessions ?? []) {
      const grant = await sessionProGrant(session, userId);
      if (grant.granted) {
        allowed = true;
        break;
      }
    }
  }
  cacheSet(sessionAccessCache, userId, allowed);
  return allowed;
}

/**
 * Drop cached entitlement/access for one user. The Razorpay webhook
 * calls this after a grant/refund so the app's status polling sees
 * the new state immediately instead of after the 60s cache TTL.
 */
export function invalidateProCache(userId: string): void {
  entitlementCache.delete(userId);
  sessionAccessCache.delete(userId);
}

export interface OwnProStatus {
  isPro: boolean;
  expiresAtMs: number | null;
  enforced: boolean;
}

/** Own entitlement for the paywall status/restore check. Pre-launch
 *  (gate not enforced) reports isPro from the row only — it never
 *  fabricates a grant; the app keeps its test-unlock behaviour.
 *  Always a fresh read: the webhook that granted Pro usually ran on
 *  another serverless instance, whose invalidateProCache cannot
 *  reach this instance's 60s cache. Polling is rate-limited
 *  (RAZORPAY_STATUS_RATE), so the DB cost is bounded. */
export async function ownProStatus(
  userId: string,
  nowMs: number = Date.now()
): Promise<OwnProStatus> {
  const row = await entitlementRow(userId, { fresh: true });
  const isPro = rowIsPro(row, nowMs);
  // Music gates on this instance must not keep a stale "no access".
  if (isPro) sessionAccessCache.delete(userId);
  return {
    isPro,
    expiresAtMs: isPro ? (row!.expires_at_ms as number) : null,
    enforced: proGateEnforced(),
  };
}
