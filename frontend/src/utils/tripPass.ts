/**
 * tripPass.ts — pure subscription catalogue + Trip Pass date mapping.
 *
 * Approved design (2026-12-19): any one member pays, the whole group (up to 5) rides free.
 * Google Play has no arbitrary-duration or future-dated subscription,
 * so the trip plan is prepaid base plans (3-day / 1-week) under the
 * same `pro` subscription as monthly/yearly auto-renew. Prepaid
 * access starts at purchase and top-ups stack (Play extends expiry).
 * The date picker maps trip dates to the cheapest covering tier(s)
 * and shows the exact expiry that buying now would give.
 *
 * No React Native imports: unit-tested directly from tests/.
 */

export type ProPackageId = 'trip_3d' | 'trip_1w' | 'monthly' | 'yearly';

export interface ProCatalogueEntry {
  /** RevenueCat package identifier in offering `default`. */
  packageId: ProPackageId;
  /** Play subscription product id (one product, four base plans). */
  productId: string;
  /** Play base plan id. */
  basePlanId: string;
  title: string;
  kind: 'prepaid' | 'auto-renew';
  /** Access days granted per purchase (prepaid) / billing period days. */
  days: number;
  /** India list price set in Play Console (display fallback only —
   *  the paywall always prefers Play's localised priceString). */
  indiaPriceInr: number;
  periodLabel: string;
  badge?: string;
  trialDays?: number;
}

export const PRO_ENTITLEMENT_ID = 'pro';
export const PRO_OFFERING_ID = 'default';
export const PRO_PRODUCT_ID = 'pro';

export const PRO_CATALOGUE: readonly ProCatalogueEntry[] = [
  {
    packageId: 'trip_3d',
    productId: PRO_PRODUCT_ID,
    basePlanId: 'trip-3day',
    title: 'Trip Pass · 3 days',
    kind: 'prepaid',
    days: 3,
    indiaPriceInr: 79,
    periodLabel: 'one payment, no auto-renew',
  },
  {
    packageId: 'trip_1w',
    productId: PRO_PRODUCT_ID,
    basePlanId: 'trip-1week',
    title: 'Trip Pass · 1 week',
    kind: 'prepaid',
    days: 7,
    indiaPriceInr: 149,
    periodLabel: 'one payment, no auto-renew',
    badge: 'Best for trips',
  },
  {
    packageId: 'monthly',
    productId: PRO_PRODUCT_ID,
    basePlanId: 'monthly',
    title: 'Monthly',
    kind: 'auto-renew',
    days: 30,
    indiaPriceInr: 149,
    periodLabel: 'per month, cancel anytime',
  },
  {
    packageId: 'yearly',
    productId: PRO_PRODUCT_ID,
    basePlanId: 'yearly',
    title: 'Yearly',
    kind: 'auto-renew',
    days: 365,
    indiaPriceInr: 999,
    periodLabel: 'per year, cancel anytime',
    badge: '7-day free trial',
    trialDays: 7,
  },
] as const;

export function catalogueEntry(id: ProPackageId): ProCatalogueEntry {
  const entry = PRO_CATALOGUE.find((e) => e.packageId === id);
  if (!entry) throw new Error(`unknown Pro package ${id}`);
  return entry;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export interface TripPassPlan {
  /** Whole trip days needing cover (end - start, min 1). */
  tripDays: number;
  /** Prepaid purchases that cover the trip, in buy order. */
  purchases: ProPackageId[];
  /** Total access days those purchases grant. */
  coverDays: number;
  /** India list total for the suggested purchases. */
  totalInr: number;
  /** If bought at `nowMs`, access runs until this epoch ms. */
  expiryMs: number;
  /** True when the trip already started / starts today: buy now.
   *  Prepaid access starts at purchase, so buying early wastes days. */
  buyNow: boolean;
  /** Human hint, e.g. "Buy on 21 Dec so no days are wasted". */
  hint: string;
}

function startOfDayMs(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * Map trip dates to prepaid tiers. Cover is counted from the later
 * of trip start / now (prepaid starts at purchase; a trip already
 * under way only needs its remaining days). Cheapest covering combo
 * of 3-day (₹79) and 1-week (₹149) passes; ties prefer fewer
 * purchases. Trips over 30 days point at monthly instead — the
 * caller shows that option; here we still return the prepaid combo
 * so the comparison is honest.
 */
export function planTripPass(
  startMs: number,
  endMs: number,
  nowMs: number
): TripPassPlan | { error: string } {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || !Number.isFinite(nowMs)) {
    return { error: 'Pick your trip dates.' };
  }
  const startDay = startOfDayMs(startMs);
  const endDay = startOfDayMs(endMs);
  const today = startOfDayMs(nowMs);
  if (endDay < startDay) return { error: 'Trip end is before its start.' };
  if (endDay < today) return { error: 'That trip is already over.' };
  // Bound the search: absurd ranges (year 9999) must not turn the
  // combo loop quadratic. Yearly is the right plan past this.
  if (endDay - today > 366 * DAY_MS) {
    return { error: 'That trip is over a year away — Yearly covers it better.' };
  }

  // Inclusive day count: 21st → 30th is 10 days of driving.
  const tripDays = Math.round((endDay - startDay) / DAY_MS) + 1;
  // Days still needing cover if bought today.
  const remainingDays =
    Math.round((endDay - Math.max(startDay, today)) / DAY_MS) + 1;

  let best: { purchases: ProPackageId[]; coverDays: number; totalInr: number } | null =
    null;
  for (let weeks = 0; weeks <= Math.ceil(remainingDays / 7) + 1; weeks++) {
    for (let threes = 0; threes <= Math.ceil(remainingDays / 3) + 1; threes++) {
      const coverDays = weeks * 7 + threes * 3;
      if (coverDays < remainingDays) continue;
      const totalInr = weeks * 149 + threes * 79;
      const purchases: ProPackageId[] = [
        ...Array<ProPackageId>(weeks).fill('trip_1w'),
        ...Array<ProPackageId>(threes).fill('trip_3d'),
      ];
      if (
        !best ||
        totalInr < best.totalInr ||
        (totalInr === best.totalInr && purchases.length < best.purchases.length)
      ) {
        best = { purchases, coverDays, totalInr };
      }
    }
  }
  // remainingDays >= 1 always has a cover (one 3-day pass).
  const chosen = best as NonNullable<typeof best>;
  const buyNow = startDay <= today;
  const buyOn = new Date(startDay).toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
  });
  return {
    tripDays,
    purchases: chosen.purchases,
    coverDays: chosen.coverDays,
    totalInr: chosen.totalInr,
    expiryMs: nowMs + chosen.coverDays * DAY_MS,
    buyNow,
    hint: buyNow
      ? 'Access starts the moment you pay and top-ups add days.'
      : `Tip: buy on ${buyOn} so no paid days are wasted — access starts at purchase.`,
  };
}

/** Expiry preview if a single package is bought at `nowMs`
 *  (stacking on top of an existing expiry when given). */
export function expiryAfterPurchase(
  id: ProPackageId,
  nowMs: number,
  currentExpiryMs?: number | null
): number {
  const base = Math.max(nowMs, currentExpiryMs ?? 0);
  return base + catalogueEntry(id).days * DAY_MS;
}

// ── Entitlement honesty ─────────────────────────────────────────────

export interface CachedEntitlement {
  isPro: boolean;
  /** Supabase user id this cache belongs to (account-switch guard). */
  userId?: string | null;
  /** Epoch ms access ends; null = no known expiry (auto-renew). */
  expiresAtMs: number | null;
  checkedAtMs: number;
  /** Who said so: Play, or our server (Razorpay). Absent in old caches. */
  source?: 'store' | 'server';
}

/**
 * Offline rule: a cached Pro is honoured only while its known expiry
 * is still in the future. Auto-renew with no expiry date is honoured
 * for a bounded grace window after the last successful check, then
 * fails closed until the store can be reached again — a cancelled
 * subscription must not unlock Pro forever offline.
 */
export const OFFLINE_GRACE_MS = 7 * DAY_MS;

export function cachedEntitlementUsable(
  cached: CachedEntitlement | null,
  nowMs: number
): boolean {
  if (!cached || !cached.isPro) return false;
  if (!Number.isFinite(cached.checkedAtMs) || !Number.isFinite(nowMs)) return false;
  // A checkedAt far in the future means the device clock was moved
  // back (or the cache was tampered with): fail closed beyond a
  // small skew allowance instead of honouring grace forever.
  if (cached.checkedAtMs > nowMs + 5 * 60 * 1000) return false;
  if (cached.expiresAtMs != null) {
    return Number.isFinite(cached.expiresAtMs) && cached.expiresAtMs > nowMs;
  }
  return nowMs - cached.checkedAtMs <= OFFLINE_GRACE_MS;
}

/** Partner-grant rule (any member pays, group rides free): a partner's Pro
 *  broadcast unlocks this device only until the stated expiry, and
 *  never beyond a sane cap — a forged far-future expiry is clamped. */
// 48h, not the payer's full term: the grant only needs to cover
// this drive (re-announced on reconnect / every 12h in AppContext).
// A short cap also limits a forged claim and avoids revealing the
// payer's exact subscription expiry date to the partner.
export const PARTNER_GRANT_MAX_MS = 48 * 60 * 60 * 1000;

export function partnerGrantExpiry(
  claimedExpiryMs: unknown,
  nowMs: number
): number | null {
  if (typeof claimedExpiryMs !== 'number' || !Number.isFinite(claimedExpiryMs)) {
    return null;
  }
  if (claimedExpiryMs <= nowMs) return null;
  return Math.min(claimedExpiryMs, nowMs + PARTNER_GRANT_MAX_MS);
}

// ── Purchase error mapping ──────────────────────────────────────────

export type PurchaseOutcomeKind =
  | 'success'
  | 'cancelled'
  | 'pending'
  | 'declined'
  | 'already-owned'
  | 'unavailable'
  | 'error';

export interface PurchaseOutcome {
  kind: PurchaseOutcomeKind;
  message: string;
}

/**
 * Map RevenueCat/Play errors to calm, honest UI copy. Codes are
 * RevenueCat PURCHASES_ERROR_CODE values; userCancelled and the
 * pending-payment shape are checked first because Play reports
 * slow/pending test instruments that way.
 */
export function mapPurchaseError(err: unknown): PurchaseOutcome {
  const e = (err ?? {}) as {
    userCancelled?: boolean;
    code?: string | number;
    message?: string;
  };
  if (e.userCancelled) {
    return { kind: 'cancelled', message: 'Purchase cancelled. Nothing was charged.' };
  }
  const code = String(e.code ?? '');
  const msg = (e.message ?? '').toLowerCase();
  if (
    code === 'PAYMENT_PENDING_ERROR' ||
    code === '20' ||
    msg.includes('pending')
  ) {
    return {
      kind: 'pending',
      message:
        'Payment is pending with Google Play. Pro unlocks automatically once it clears.',
    };
  }
  if (code === 'PRODUCT_ALREADY_PURCHASED_ERROR' || code === '6') {
    return {
      kind: 'already-owned',
      message: 'You already have Pro. Tap Restore purchases if it is not showing.',
    };
  }
  if (
    code === 'PURCHASE_NOT_ALLOWED_ERROR' ||
    code === '3' ||
    code === 'STORE_PROBLEM_ERROR' ||
    code === '2' ||
    msg.includes('not available') ||
    msg.includes('unavailable')
  ) {
    return {
      kind: 'unavailable',
      message: 'Purchases are not available right now. Try again in a bit.',
    };
  }
  if (
    code === 'PURCHASE_INVALID_ERROR' ||
    code === '4' ||
    msg.includes('declin') ||
    msg.includes('payment method')
  ) {
    return {
      kind: 'declined',
      message: 'Payment was declined. Check your payment method in Google Play.',
    };
  }
  if (code === 'NETWORK_ERROR' || code === '10' || msg.includes('network')) {
    return {
      kind: 'error',
      message: 'Network problem during purchase. Nothing was charged — try again.',
    };
  }
  return {
    kind: 'error',
    message: 'Purchase did not complete. Nothing was charged — try again.',
  };
}
