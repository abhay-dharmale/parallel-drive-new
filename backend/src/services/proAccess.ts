/**
 * proAccess.ts — server-side Pro verification (audit R3-1).
 *
 * The pro_status broadcast is only a hint; authority lives here. A
 * drive's Pro state is decided from pro_entitlements (webhook-fed)
 * for the whole roster — any one member's Pro covers the group
 * (up to 5, Phase 3A) while the payer is present, and graces to
 * session end after the payer leaves — never from anything a
 * client claims. Results are cached in-memory for 60s per
 * user/session so music gates and grant checks add no drive-loop
 * database traffic. Roster entitlements are ONE .in() query.
 */

import supabase from './supabaseClient';
import {
  ProEntitlementRow,
  ProGraceRecord,
  groupProGrant,
  partnerGrantExpiresAtMs,
  proGateEnforced,
  proGraceExpiresAtMs,
  rowIsPro,
} from '../lib/proEntitlement';
import { entitlementHonouredInMode, razorpayEnvironment } from '../lib/razorpay';
import { fetchRoster } from './sessionParticipants';

const CACHE_TTL_MS = 60 * 1000;
const CACHE_MAX = 2000;

interface CacheEntry<T> {
  value: T;
  atMs: number;
}

const entitlementCache = new Map<string, CacheEntry<ProEntitlementRow | null>>();
const sessionAccessCache = new Map<string, CacheEntry<boolean>>();
// Grace upserts are throttled per session and payer: the grant endpoint is
// hint-driven, but five members verifying at once must not write
// five identical rows.
const graceWriteCache = new Map<string, CacheEntry<number>>();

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

function honouredRow(
  raw: (ProEntitlementRow & { environment?: string | null }) | null
): ProEntitlementRow | null {
  // A Razorpay test-mode grant (free test UPI) stops counting once
  // the live key is configured: treat it as no entitlement.
  return raw &&
    entitlementHonouredInMode(raw.environment, razorpayEnvironment(process.env.RAZORPAY_KEY_ID))
    ? { is_pro: raw.is_pro, expires_at_ms: raw.expires_at_ms }
    : null;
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
    // error must not lock a paying member out for a full minute.
    console.error('[proAccess] entitlement read failed:', error.message);
    return null;
  }
  const row = honouredRow(
    (data as (ProEntitlementRow & { environment?: string | null }) | null) ?? null
  );
  cacheSet(entitlementCache, userId, row);
  return row;
}

/** One .in() query for the whole roster's entitlements. */
async function rosterEntitlements(
  rosterUserIds: readonly string[]
): Promise<Map<string, ProEntitlementRow | null>> {
  const out = new Map<string, ProEntitlementRow | null>();
  const missing: string[] = [];
  for (const userId of rosterUserIds) {
    const cached = cacheGet(entitlementCache, userId);
    if (cached !== undefined) out.set(userId, cached);
    else missing.push(userId);
  }
  if (missing.length === 0) return out;
  const { data, error } = await supabase
    .from('pro_entitlements')
    .select('user_id, is_pro, expires_at_ms, environment')
    .in('user_id', missing);
  if (error) {
    // Fail closed for the uncached members, uncached so a retry
    // can succeed; cached rows still count.
    console.error('[proAccess] roster entitlement read failed:', error.message);
    for (const userId of missing) out.set(userId, null);
    return out;
  }
  const seen = new Set<string>();
  for (const raw of (data ?? []) as Array<
    ProEntitlementRow & { user_id: string; environment?: string | null }
  >) {
    const row = honouredRow(raw);
    out.set(raw.user_id, row);
    cacheSet(entitlementCache, raw.user_id, row);
    seen.add(raw.user_id);
  }
  for (const userId of missing) {
    if (!seen.has(userId)) {
      out.set(userId, null);
      cacheSet(entitlementCache, userId, null);
    }
  }
  return out;
}

// ─── Payer-leaves grace (session_pro_grace, service-role only) ───
// Written while a payer is present (grant verification) and at
// the payer's leave; read when no present member is Pro. Every
// failure is non-fatal: before the Phase 3A migration lands, or
// on a transient DB error, coverage simply behaves as it did
// pre-grace (payer-present only) instead of erroring the grant.

async function readProGrace(sessionId: string): Promise<ProGraceRecord | null> {
  const { data, error } = await supabase
    .from('session_pro_grace')
    .select('payer_user_id, expires_at_ms')
    .eq('session_id', sessionId)
    .maybeSingle();
  if (error) {
    console.warn('[proAccess] grace read unavailable:', error.message);
    return null;
  }
  if (!data) return null;
  return {
    payerUserId: data.payer_user_id as string,
    expiresAtMs: Number(data.expires_at_ms),
  };
}

export async function recordProGrace(input: {
  sessionId: string;
  payerUserId: string;
  payerExpiresAtMs: number;
  sessionMaxExpiresAtMs?: number | null;
  nowMs?: number;
}): Promise<void> {
  const nowMs = input.nowMs ?? Date.now();
  const expiresAtMs = proGraceExpiresAtMs({
    payerExpiresAtMs: input.payerExpiresAtMs,
    sessionMaxExpiresAtMs: input.sessionMaxExpiresAtMs,
    nowMs,
  });
  if (expiresAtMs <= nowMs) return;
  // The 48h cap moves with the clock, so compare within the cache time.
  const cacheKey = `${input.sessionId}:${input.payerUserId}`;
  const lastWrite = cacheGet(graceWriteCache, cacheKey);
  if (lastWrite !== undefined && lastWrite >= expiresAtMs - CACHE_TTL_MS) return;
  const { error } = await supabase.from('session_pro_grace').upsert(
    {
      session_id: input.sessionId,
      payer_user_id: input.payerUserId,
      expires_at_ms: expiresAtMs,
      updated_at: new Date(nowMs).toISOString(),
    },
    { onConflict: 'session_id' }
  );
  if (error) {
    console.warn('[proAccess] grace write unavailable:', error.message);
    return;
  }
  cacheSet(graceWriteCache, cacheKey, expiresAtMs);
}

/**
 * At a member's leave: if the leaver is Pro, persist grace to
 * session end for the remaining group. Best-effort, never throws
 * into the leave response.
 */
export async function recordProGraceOnLeave(input: {
  sessionId: string;
  leaverUserId: string;
  sessionMaxExpiresAtMs?: number | null;
}): Promise<void> {
  try {
    if (!proGateEnforced()) return;
    const row = await entitlementRow(input.leaverUserId, { fresh: true });
    const expiry = partnerGrantExpiresAtMs(row, Date.now());
    if (expiry === null || !row?.expires_at_ms) return;
    await recordProGrace({
      sessionId: input.sessionId,
      payerUserId: input.leaverUserId,
      payerExpiresAtMs: row.expires_at_ms,
      sessionMaxExpiresAtMs: input.sessionMaxExpiresAtMs,
    });
  } catch (err) {
    console.warn('[proAccess] grace-on-leave failed:', (err as Error).message);
  }
}

export interface SessionProGrant {
  granted: boolean;
  /** Grant expiry (capped 48h / session end) when granted. */
  expiresAtMs: number | null;
  source: 'self' | 'partner' | 'group' | 'grace' | 'pre-launch' | 'none';
  enforced: boolean;
}

export interface SessionProShape {
  id?: string;
  creator_id: string;
  partner_id: string | null;
  status: string;
  max_expires_at?: string | null;
}

/**
 * Pro grant for one participant of one session. Caller has
 * already verified participation. Any roster member's Pro covers
 * the group; the roster comes from the caller when it already
 * fetched one, else it is fetched here (legacy creator/partner
 * included by fetchRoster's merge).
 */
export async function sessionProGrant(
  session: SessionProShape,
  requesterId: string,
  nowMs: number = Date.now(),
  rosterUserIds?: readonly string[]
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
  const roster =
    rosterUserIds && rosterUserIds.length > 0
      ? [...rosterUserIds]
      : session.id
        ? (await fetchRoster({ ...session, id: session.id })).map((p) => p.userId)
        : [session.creator_id, session.partner_id].filter(
            (id): id is string => Boolean(id)
          );
  // Off the roster (just left): no cover from this drive.
  if (!roster.includes(requesterId)) {
    return { granted: false, expiresAtMs: null, source: 'none', enforced };
  }
  const rowsByUserId = await rosterEntitlements(roster);
  const legacyPartnerId =
    session.creator_id === requesterId ? session.partner_id : session.creator_id;
  let decision = groupProGrant({
    rosterUserIds: roster,
    rowsByUserId,
    requesterId,
    legacyPartnerId,
    nowMs,
  });
  const sessionMaxExpiresAtMs = session.max_expires_at
    ? new Date(session.max_expires_at).getTime()
    : null;
  if (decision.granted && decision.payerUserId && session.id) {
    // Payer present: keep the grace record fresh so their leaving
    // later (even without a leave call reaching us) still graces.
    const payerRow = rowsByUserId.get(decision.payerUserId);
    if (payerRow?.expires_at_ms) {
      void recordProGrace({
        sessionId: session.id,
        payerUserId: decision.payerUserId,
        payerExpiresAtMs: payerRow.expires_at_ms,
        sessionMaxExpiresAtMs,
        nowMs,
      });
    }
  }
  if (!decision.granted && session.id) {
    const grace = await readProGrace(session.id);
    // A refunded payer no longer covers the group.
    if (grace && rowIsPro(await entitlementRow(grace.payerUserId), nowMs)) {
      decision = groupProGrant({
        rosterUserIds: roster,
        rowsByUserId,
        requesterId,
        legacyPartnerId,
        grace,
        nowMs,
      });
    }
  }
  return {
    granted: decision.granted,
    expiresAtMs: decision.expiresAtMs,
    source: decision.source,
    enforced,
  };
}

/**
 * Music-gate check: own Pro, or Pro via any live drive the user
 * is in (any member paid, or payer-leaves grace). Audius/core
 * never call this. Pre-launch (gate not enforced) returns true
 * so test builds are unaffected.
 */
export async function userHasProAccess(userId: string): Promise<boolean> {
  if (!proGateEnforced()) return true;
  const cached = cacheGet(sessionAccessCache, userId);
  if (cached !== undefined) return cached;

  let allowed = rowIsPro(await entitlementRow(userId), Date.now());
  if (!allowed) {
    // Live sessions via the roster table (members 3-5 included),
    // unioned with the legacy creator/partner mirror for sessions
    // whose participant rows predate the backfill window.
    const sessionIds = new Set<string>();
    const { data: memberships, error: membershipError } = await supabase
      .from('session_participants')
      .select('session_id')
      .eq('user_id', userId)
      // Newest first: rows of ended drives stay and must not hide the live one.
      .order('joined_at', { ascending: false })
      .limit(50);
    if (membershipError) {
      console.error('[proAccess] membership lookup failed:', membershipError.message);
    } else {
      for (const row of memberships ?? []) sessionIds.add(row.session_id as string);
    }
    const { data: legacySessions, error: legacyError } = await supabase
      .from('sessions')
      .select('id')
      .or(`creator_id.eq.${userId},partner_id.eq.${userId}`)
      .in('status', ['waiting', 'active'])
      .limit(5);
    if (legacyError) {
      console.error('[proAccess] session lookup failed:', legacyError.message);
      if (sessionIds.size === 0) return false; // fail closed, uncached
    } else {
      for (const row of legacySessions ?? []) sessionIds.add(row.id as string);
    }
    if (sessionIds.size > 0) {
      const { data: sessions, error } = await supabase
        .from('sessions')
        .select('id, creator_id, partner_id, status, max_expires_at')
        .in('id', [...sessionIds])
        .in('status', ['waiting', 'active'])
        .limit(5);
      if (error) {
        console.error('[proAccess] live session lookup failed:', error.message);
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
