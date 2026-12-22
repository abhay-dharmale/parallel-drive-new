/**
 * purchaseService.ts
 *
 * RevenueCat entitlement management for Parallel Drive Pro.
 *
 * Approved design (2026-12-19): host-only pays, partner free.
 * One Play subscription product `pro`, four base plans:
 * Trip Pass 3-day ₹79 / 1-week ₹149 (prepaid, top-ups stack),
 * Monthly ₹149, Yearly ₹999 with 7-day trial (auto-renew).
 * Catalogue + date mapping live in utils/tripPass.ts; console IDs
 * there must match Play Console / RevenueCat exactly (checklist:
 * research_notes/revenuecat-console-checklist.md).
 *
 * Fail-closed rules kept from audit F6: demo/missing keys never
 * unlock Pro in production; offline cache honoured only inside its
 * known expiry / bounded grace (see cachedEntitlementUsable).
 */

import { Platform } from 'react-native';
import Purchases, {
  CustomerInfo,
  PurchasesPackage,
} from 'react-native-purchases';
import * as SecureStore from 'expo-secure-store';
import {
  CachedEntitlement,
  PRO_CATALOGUE,
  PRO_ENTITLEMENT_ID,
  ProPackageId,
  PurchaseOutcome,
  cachedEntitlementUsable,
  catalogueEntry,
  mapPurchaseError,
  partnerGrantExpiry,
} from '../utils/tripPass';
import { authFetch } from './supabaseClient';

const REVENUECAT_APPLE_KEY =
  process.env.EXPO_PUBLIC_REVENUECAT_APPLE_KEY || 'appl_demo_key';
const REVENUECAT_GOOGLE_KEY =
  process.env.EXPO_PUBLIC_REVENUECAT_GOOGLE_KEY || 'goog_demo_key';

const PRO_CACHE_KEY = 'parallel_drive_pro_entitlement_v2';
const LEGACY_PRO_KEY = 'parallel_drive_pro_entitlement';
const ENTITLEMENT_ID = PRO_ENTITLEMENT_ID;

// Test-phase Pro unlock: while Play Store products do not exist yet,
// EXPO_PUBLIC_PRO_TEST_UNLOCK=true treats the user as Pro so Pro
// features can be tested end to end. app.config.js refuses to build
// the production profile with this flag set, so it can only ever
// exist in preview/development/local builds. Default/absent = off,
// fail closed as before.
const PRO_TEST_UNLOCK = process.env.EXPO_PUBLIC_PRO_TEST_UNLOCK === 'true';

let isInitialized = false;
let identifiedUserId: string | null = null;
let initPromise: Promise<void> | null = null;
let listenerAdded = false;
// In-memory entitlement: music gates call hasProAccess() often; a
// store round-trip + keychain write per call is waste on weak links.
let memoryEntitlement: { ent: ProEntitlement; atMs: number } | null = null;
let entitlementInFlight: Promise<ProEntitlement> | null = null;
const ENTITLEMENT_TTL_MS = 60 * 1000;
let lastCacheWrite: string | null = null;
let lastCacheWriteAtMs = 0;

export interface ProPackageOption {
  identifier: ProPackageId;
  title: string;
  /** Play-localised price when the offering loaded; catalogue India
   *  list price otherwise (display only, never purchasable). */
  priceString: string;
  period: string;
  badge?: string;
  kind: 'prepaid' | 'auto-renew';
  days: number;
  /** True only when a real RevenueCat package backs this option. */
  purchasable: boolean;
  rawPackage?: PurchasesPackage;
}

export interface ProEntitlement {
  isPro: boolean;
  expiresAtMs: number | null;
  willRenew: boolean;
  isTrial: boolean;
  /** Where the answer came from, for honest UI copy. */
  source: 'store' | 'cache' | 'test-unlock' | 'none';
}

// ── Change listeners (paywall, Music tab, drive grant) ──────────────

type ProListener = () => void;
const listeners = new Set<ProListener>();

export function subscribeProChanges(listener: ProListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notifyProChanged(): void {
  listeners.forEach((l) => {
    try {
      l();
    } catch {
      // A broken listener must not break purchases.
    }
  });
}

// ── Partner grant (host pays, partner free) ─────────────────────────
// Server-verified (audit R3-1): the pro_status broadcast is only a
// HINT to ask the backend; authority is pro_entitlements via
// GET /api/sessions/:id/pro-grant (participant-checked). A claimed
// expiry alone never unlocks anything — two free users cannot
// unlock each other. In-memory only, scoped to the current drive;
// leaving the drive drops the grant. When the backend is
// unreachable, the last VERIFIED grant is honoured until its
// expiry (capped 48h by the server), then fail closed.

let partnerGrantExpiresAtMs: number | null = null;
let partnerGrantSessionId: string | null = null;
let grantVerifyInFlight: Promise<void> | null = null;
let lastGrantVerifyAtMs = 0;
const GRANT_VERIFY_MIN_INTERVAL_MS = 30 * 1000;

function applyVerifiedGrant(expiry: number | null): void {
  if (expiry === partnerGrantExpiresAtMs) return;
  partnerGrantExpiresAtMs = expiry;
  notifyProChanged();
}

/**
 * Verify (or re-verify) the partner grant for a session against
 * the backend. Called on the pro_status hint, on partner join /
 * reconcile, and on the 12h re-announce cadence. Deduped: at most
 * one in flight, at most one per 30s unless forced — no drive-loop
 * traffic.
 */
export function verifyPartnerProGrant(
  sessionId: string,
  opts?: { force?: boolean }
): void {
  if (!sessionId) return;
  if (partnerGrantSessionId !== sessionId) {
    partnerGrantSessionId = sessionId;
    partnerGrantExpiresAtMs = null;
    lastGrantVerifyAtMs = 0;
  }
  const now = Date.now();
  if (grantVerifyInFlight) return;
  if (!opts?.force && now - lastGrantVerifyAtMs < GRANT_VERIFY_MIN_INTERVAL_MS) {
    return;
  }
  lastGrantVerifyAtMs = now;
  grantVerifyInFlight = (async () => {
    try {
      const res = await authFetch(`/api/sessions/${sessionId}/pro-grant`, {
        timeoutMs: 8000,
      });
      if (partnerGrantSessionId !== sessionId) return; // drive changed
      if (!res.ok) return; // keep last verified grant until expiry
      const body = (await res.json().catch(() => null)) as {
        granted?: boolean;
        expiresAtMs?: number | null;
        source?: string;
      } | null;
      if (!body || body.granted !== true) {
        applyVerifiedGrant(null);
        return;
      }
      if (body.source === 'pre-launch') {
        // Payments not live yet: backend gate open, test-unlock
        // partner flow keeps working. Bounded 48h, re-verified on
        // cadence; fails closed the moment enforcement turns on.
        applyVerifiedGrant(Date.now() + 48 * 60 * 60 * 1000);
        return;
      }
      applyVerifiedGrant(partnerGrantExpiry(body.expiresAtMs, Date.now()));
    } catch {
      // Unreachable: honour last verified grant until its expiry.
    } finally {
      grantVerifyInFlight = null;
    }
  })();
}

/**
 * pro_status broadcast received: a hint, never authority. Triggers
 * backend verification for the current session.
 */
export function partnerProGrantHint(sessionId: string | null): void {
  if (sessionId) verifyPartnerProGrant(sessionId, { force: true });
}

export function clearPartnerProGrant(): void {
  partnerGrantSessionId = null;
  lastGrantVerifyAtMs = 0;
  if (partnerGrantExpiresAtMs === null) return;
  partnerGrantExpiresAtMs = null;
  notifyProChanged();
}

export function hasPartnerProGrant(nowMs: number = Date.now()): boolean {
  return partnerGrantExpiresAtMs != null && partnerGrantExpiresAtMs > nowMs;
}

// ── Secure-store cache ──────────────────────────────────────────────

async function readCache(): Promise<CachedEntitlement | null> {
  try {
    // Legacy boolean cache (pre-PR #43) has no expiry: honouring it
    // as "just checked" would grant Pro forever offline. Nobody has
    // paid yet (no Play products), so delete it and fail closed.
    const legacy = await SecureStore.getItemAsync(LEGACY_PRO_KEY);
    if (legacy !== null) {
      await SecureStore.deleteItemAsync(LEGACY_PRO_KEY).catch(() => {});
    }
    const raw = await SecureStore.getItemAsync(PRO_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedEntitlement;
    if (typeof parsed?.isPro !== 'boolean') return null;
    if (!Number.isFinite(parsed.checkedAtMs)) return null;
    if (parsed.expiresAtMs != null && !Number.isFinite(parsed.expiresAtMs)) return null;
    // Account-switch guard: another user's cached Pro must not
    // unlock this user (anonymous ids change on reinstall/reset).
    if (parsed.userId && identifiedUserId && parsed.userId !== identifiedUserId) {
      await SecureStore.deleteItemAsync(PRO_CACHE_KEY).catch(() => {});
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function writeCache(ent: CachedEntitlement): Promise<void> {
  // Skip redundant keychain writes: same state re-checked within
  // the hour needs no write (checkedAt refresh for grace is hourly).
  const fingerprint = `${ent.isPro}|${ent.expiresAtMs}|${ent.userId ?? ''}`;
  const now = Date.now();
  if (fingerprint === lastCacheWrite && now - lastCacheWriteAtMs < 60 * 60 * 1000) {
    return;
  }
  try {
    await SecureStore.setItemAsync(PRO_CACHE_KEY, JSON.stringify(ent));
    lastCacheWrite = fingerprint;
    lastCacheWriteAtMs = now;
  } catch (err) {
    console.warn('[purchaseService] failed to cache entitlement:', err);
  }
}

function entitlementFromCustomerInfo(info: CustomerInfo): ProEntitlement {
  const ent = info.entitlements.active[ENTITLEMENT_ID];
  if (!ent) {
    return { isPro: false, expiresAtMs: null, willRenew: false, isTrial: false, source: 'store' };
  }
  return {
    isPro: true,
    expiresAtMs: ent.expirationDateMillis ?? null,
    willRenew: Boolean(ent.willRenew),
    isTrial: ent.periodType === 'TRIAL',
    source: 'store',
  };
}

async function cacheEntitlement(ent: ProEntitlement): Promise<void> {
  memoryEntitlement = { ent, atMs: Date.now() };
  await writeCache({
    isPro: ent.isPro,
    expiresAtMs: ent.expiresAtMs,
    checkedAtMs: Date.now(),
    userId: identifiedUserId,
  });
}

// ── RevenueCat initialization ───────────────────────────────────────

function apiKeyForPlatform(): string {
  return Platform.OS === 'ios' ? REVENUECAT_APPLE_KEY : REVENUECAT_GOOGLE_KEY;
}

function hasRealKey(): boolean {
  const key = apiKeyForPlatform();
  return Boolean(key) && !key.includes('demo_key');
}

export async function initPurchases(userId?: string): Promise<void> {
  if (isInitialized) {
    if (userId) await identifyPurchasesUser(userId);
    return;
  }
  // Singleflight: App.tsx init and AppContext identify can race;
  // configuring twice would stack duplicate update listeners.
  if (initPromise) {
    await initPromise;
    if (userId) await identifyPurchasesUser(userId);
    return;
  }
  initPromise = doInitPurchases(userId).finally(() => {
    initPromise = null;
  });
  await initPromise;
}

async function doInitPurchases(userId?: string): Promise<void> {

  // Skip native billing initialization with dummy keys. In
  // production this means Pro stays locked (fail closed, audit F6)
  // and the misconfiguration is loud in the logs.
  if (!hasRealKey()) {
    if (!__DEV__) {
      console.error('[purchaseService] RevenueCat keys missing in production build — Pro locked');
    } else {
      console.log('[purchaseService] RevenueCat demo mode active');
    }
    isInitialized = true;
    return;
  }

  try {
    Purchases.configure({ apiKey: apiKeyForPlatform(), appUserID: userId || undefined });
    if (userId) identifiedUserId = userId;
    // Live entitlement changes (renewal, expiry, refund, top-up)
    // update cache + listeners without a manual refresh.
    if (!listenerAdded) {
      listenerAdded = true;
      Purchases.addCustomerInfoUpdateListener((info) => {
        const ent = entitlementFromCustomerInfo(info);
        const prev = memoryEntitlement?.ent;
        void cacheEntitlement(ent).then(() => {
          if (!prev || prev.isPro !== ent.isPro || prev.expiresAtMs !== ent.expiresAtMs) {
            notifyProChanged();
          }
        });
      });
    }
    isInitialized = true;
  } catch (err) {
    console.warn('[purchaseService] Purchases.configure warning:', err);
  }
}

/**
 * Bind RevenueCat's appUserID to the Supabase user id so the backend
 * webhook can map purchases to the drive host. Anonymous-auth ids
 * are stable per install; call once auth is ready.
 */
export async function identifyPurchasesUser(userId: string): Promise<void> {
  if (!userId || identifiedUserId === userId) return;
  if (!isInitialized) {
    await initPurchases(userId);
    return;
  }
  identifiedUserId = userId;
  memoryEntitlement = null;
  entitlementInFlight = null;
  offeringsCache = null;
  if (!hasRealKey()) {
    notifyProChanged();
    return;
  }
  try {
    // Purchases.logIn returns customerInfo directly — cache it so listeners
    // don't immediately fire a duplicate getCustomerInfo() round-trip.
    const { customerInfo } = await Purchases.logIn(userId);
    if (customerInfo) {
      await cacheEntitlement(entitlementFromCustomerInfo(customerInfo));
    }
    notifyProChanged();
  } catch (err) {
    console.warn('[purchaseService] logIn warning:', err);
  }
}

export async function resetProStatus(): Promise<void> {
  memoryEntitlement = null;
  entitlementInFlight = null;
  offeringsCache = null;
  lastCacheWrite = null;
  await writeCache({ isPro: false, expiresAtMs: null, checkedAtMs: Date.now(), userId: identifiedUserId });
  notifyProChanged();
}

// ── Entitlement checks ──────────────────────────────────────────────

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error('store timeout')), ms)
    ),
  ]);
}

export async function getProEntitlement(): Promise<ProEntitlement> {
  if (
    memoryEntitlement &&
    Date.now() - memoryEntitlement.atMs < ENTITLEMENT_TTL_MS &&
    !PRO_TEST_UNLOCK
  ) {
    return memoryEntitlement.ent;
  }
  if (entitlementInFlight) return entitlementInFlight;
  entitlementInFlight = fetchProEntitlement().finally(() => {
    entitlementInFlight = null;
  });
  return entitlementInFlight;
}

async function fetchProEntitlement(): Promise<ProEntitlement> {
  if (PRO_TEST_UNLOCK) {
    return { isPro: true, expiresAtMs: null, willRenew: false, isTrial: false, source: 'test-unlock' };
  }

  if (isInitialized && hasRealKey()) {
    try {
      const info: CustomerInfo = await withTimeout(Purchases.getCustomerInfo(), 8000);
      const ent = entitlementFromCustomerInfo(info);
      await cacheEntitlement(ent);
      return ent;
    } catch {
      // Offline / store unreachable: fall through to cache honesty.
    }
  }

  if (!hasRealKey() && !__DEV__) {
    // Demo/missing keys FAIL CLOSED (audit F6).
    return { isPro: false, expiresAtMs: null, willRenew: false, isTrial: false, source: 'none' };
  }

  const cached = await readCache();
  const usable = cachedEntitlementUsable(cached, Date.now());
  return {
    isPro: usable,
    expiresAtMs: usable ? cached?.expiresAtMs ?? null : null,
    willRenew: false,
    isTrial: false,
    source: cached ? 'cache' : 'none',
  };
}

export async function isProUser(): Promise<boolean> {
  // Test-phase unlock (see PRO_TEST_UNLOCK). Deliberately NOT written
  // to the keychain cache: a later build without the flag must not
  // inherit a cached Pro=true from a test build.
  if (PRO_TEST_UNLOCK) return true;
  const ent = await getProEntitlement();
  return ent.isPro;
}

/**
 * Pro access for this drive: my own entitlement OR the paying
 * partner's grant (host-only payment). Music gates use this;
 * paywall/upsell copy uses isProUser() so a granted partner is
 * never told they personally own Pro.
 */
export async function hasProAccess(): Promise<boolean> {
  if (hasPartnerProGrant()) return true;
  return isProUser();
}

// ── Offerings / purchase / restore ──────────────────────────────────

function catalogueOptions(
  rawByPackageId: Map<string, PurchasesPackage>
): ProPackageOption[] {
  return PRO_CATALOGUE.map((entry) => {
    const raw = rawByPackageId.get(entry.packageId);
    return {
      identifier: entry.packageId,
      title: entry.title,
      priceString: raw?.product.priceString ?? `₹${entry.indiaPriceInr}`,
      period: entry.periodLabel,
      badge: entry.badge,
      kind: entry.kind,
      days: entry.days,
      purchasable: Boolean(raw),
      rawPackage: raw,
    };
  });
}

export interface ProPackagesResult {
  packages: ProPackageOption[];
  /** False when Play products/offering are not live yet — the
   *  paywall shows an honest "not available yet" state. */
  available: boolean;
}

let offeringsCache: { result: ProPackagesResult; atMs: number } | null = null;
let offeringsInFlight: Promise<ProPackagesResult> | null = null;
const OFFERINGS_TTL_MS = 5 * 60 * 1000;

export async function getProPackages(): Promise<ProPackagesResult> {
  if (
    offeringsCache?.result.available &&
    Date.now() - offeringsCache.atMs < OFFERINGS_TTL_MS
  ) {
    return offeringsCache.result;
  }
  if (offeringsInFlight) return offeringsInFlight;
  offeringsInFlight = fetchProPackages()
    .then((result) => {
      offeringsCache = { result, atMs: Date.now() };
      return result;
    })
    .finally(() => {
      offeringsInFlight = null;
    });
  return offeringsInFlight;
}

async function fetchProPackages(): Promise<ProPackagesResult> {
  if (!isInitialized || !hasRealKey()) {
    return { packages: catalogueOptions(new Map()), available: false };
  }
  try {
    const offerings = await withTimeout(Purchases.getOfferings(), 10000);
    const current = offerings.current;
    if (current && current.availablePackages.length > 0) {
      const byId = new Map<string, PurchasesPackage>();
      for (const pkg of current.availablePackages) {
        // Custom package identifiers (trip_3d/trip_1w) plus the
        // standard $rc_monthly/$rc_annual fallbacks, so a console
        // setup using either naming still maps to the catalogue.
        byId.set(pkg.identifier, pkg);
        if (pkg.identifier === '$rc_monthly') byId.set('monthly', pkg);
        if (pkg.identifier === '$rc_annual') byId.set('yearly', pkg);
      }
      const packages = catalogueOptions(byId);
      return { packages, available: packages.some((p) => p.purchasable) };
    }
  } catch (err) {
    console.warn('[purchaseService] getOfferings warning:', err);
  }
  return { packages: catalogueOptions(new Map()), available: false };
}

export async function purchasePro(
  option: ProPackageOption
): Promise<PurchaseOutcome & { entitlement?: ProEntitlement }> {
  if (!option.rawPackage || !isInitialized || !hasRealKey()) {
    // Products not live yet (or demo keys): honest unavailable,
    // never a fake unlock — in any build type.
    return {
      kind: 'unavailable',
      message: 'Pro plans are not available yet. They unlock once the store listing is live.',
    };
  }
  try {
    const { customerInfo } = await Purchases.purchasePackage(option.rawPackage);
    const ent = entitlementFromCustomerInfo(customerInfo);
    await cacheEntitlement(ent);
    notifyProChanged();
    if (ent.isPro) {
      return { kind: 'success', message: 'Parallel Drive Pro unlocked!', entitlement: ent };
    }
    // Prepaid top-up / pending payment can succeed at Play before
    // the entitlement lands; the update listener will catch it.
    return {
      kind: 'pending',
      message: 'Payment received. Pro unlocks in a moment — pull to refresh if needed.',
      entitlement: ent,
    };
  } catch (err) {
    return mapPurchaseError(err);
  }
}

export async function restorePurchases(): Promise<{
  isPro: boolean;
  entitlement?: ProEntitlement;
  error?: string;
}> {
  if (!isInitialized || !hasRealKey()) {
    const ent = await getProEntitlement();
    return {
      isPro: ent.isPro,
      entitlement: ent,
      error: ent.isPro ? undefined : 'Purchases are not available in this build yet.',
    };
  }
  try {
    const customerInfo = await Purchases.restorePurchases();
    const ent = entitlementFromCustomerInfo(customerInfo);
    await cacheEntitlement(ent);
    notifyProChanged();
    return { isPro: ent.isPro, entitlement: ent };
  } catch (err) {
    return { isPro: false, error: mapPurchaseError(err).message };
  }
}

/** Developer sandbox helper to instantly toggle Pro status in testing */
export async function setDevProStatus(enabled: boolean): Promise<void> {
  if (!__DEV__) return;
  memoryEntitlement = null;
  entitlementInFlight = null;
  lastCacheWrite = null;
  await writeCache({
    isPro: enabled,
    expiresAtMs: enabled ? Date.now() + 7 * 24 * 60 * 60 * 1000 : null,
    checkedAtMs: Date.now(),
    userId: identifiedUserId,
  });
  notifyProChanged();
}

export { catalogueEntry };
