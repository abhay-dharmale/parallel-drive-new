/**
 * purchaseService.ts
 *
 * In-App Purchase and Entitlement Management powered by RevenueCat.
 * Seamlessly bridges Apple StoreKit 2 (iOS) and Google Play Billing (Android).
 *
 * Features:
 * - Pro entitlement check ('pro' entitlement ID).
 * - Device keychain caching via expo-secure-store for instant offline access.
 * - Restore purchases flow (mandatory for Apple App Store approval).
 * - Developer sandbox toggle for offline local testing.
 */

import { Platform } from 'react-native';
import Purchases, {
  CustomerInfo,
  PurchasesPackage,
} from 'react-native-purchases';
import * as SecureStore from 'expo-secure-store';

const REVENUECAT_APPLE_KEY =
  process.env.EXPO_PUBLIC_REVENUECAT_APPLE_KEY || 'appl_demo_key';
const REVENUECAT_GOOGLE_KEY =
  process.env.EXPO_PUBLIC_REVENUECAT_GOOGLE_KEY || 'goog_demo_key';

const PRO_KEYCHAIN_KEY = 'parallel_drive_pro_entitlement';
const ENTITLEMENT_ID = 'pro';

// Test-phase Pro unlock: while Play Store products do not exist yet,
// EXPO_PUBLIC_PRO_TEST_UNLOCK=true treats the user as Pro so Pro
// features can be tested end to end. app.config.js refuses to build
// the production profile with this flag set, so it can only ever
// exist in preview/development/local builds. Default/absent = off,
// fail closed as before.
const PRO_TEST_UNLOCK = process.env.EXPO_PUBLIC_PRO_TEST_UNLOCK === 'true';

let isInitialized = false;

export interface ProPackageOption {
  identifier: 'monthly' | 'yearly' | 'lifetime';
  title: string;
  priceString: string;
  period: string;
  badge?: string;
  rawPackage?: PurchasesPackage;
}

// ── Secure Storage Operations ─────────────────────────────────────────────────

async function getCachedProStatus(): Promise<boolean> {
  try {
    const val = await SecureStore.getItemAsync(PRO_KEYCHAIN_KEY);
    return val === 'true';
  } catch {
    return false;
  }
}

async function setCachedProStatus(isPro: boolean): Promise<void> {
  try {
    await SecureStore.setItemAsync(PRO_KEYCHAIN_KEY, isPro ? 'true' : 'false');
  } catch (err) {
    console.warn('[purchaseService] failed to cache pro status:', err);
  }
}

// ── RevenueCat Initialization ─────────────────────────────────────────────────

export async function initPurchases(userId?: string): Promise<void> {
  if (isInitialized) return;

  const apiKey =
    Platform.OS === 'ios' ? REVENUECAT_APPLE_KEY : REVENUECAT_GOOGLE_KEY;

  // Skip native billing initialization if running in simulator with dummy keys.
  // In production this means Pro stays locked (fail closed, audit F6)
  // and the misconfiguration is loud in the logs.
  if (!apiKey || apiKey.includes('demo_key')) {
    if (!__DEV__) {
      console.error('[purchaseService] RevenueCat keys missing in production build — Pro locked');
    } else {
      console.log('[purchaseService] RevenueCat demo mode active');
    }
    isInitialized = true;
    return;
  }

  try {
    Purchases.configure({ apiKey, appUserID: userId || undefined });
    isInitialized = true;
  } catch (err) {
    console.warn('[purchaseService] Purchases.configure warning:', err);
  }
}

export async function resetProStatus(): Promise<void> {
  await setCachedProStatus(false);
}

export async function isProUser(): Promise<boolean> {
  // Test-phase unlock (see PRO_TEST_UNLOCK). Deliberately NOT written
  // to the keychain cache: a later build without the flag must not
  // inherit a cached Pro=true from a test build.
  if (PRO_TEST_UNLOCK) return true;

  const apiKey =
    Platform.OS === 'ios' ? REVENUECAT_APPLE_KEY : REVENUECAT_GOOGLE_KEY;
  const isDemoKey = !apiKey || apiKey.includes('demo_key');

  // 1. Check native RevenueCat customer info only if configured with real production key
  if (isInitialized && !isDemoKey) {
    try {
      const info: CustomerInfo = await Purchases.getCustomerInfo();
      const hasPro = Boolean(info.entitlements.active[ENTITLEMENT_ID]);
      await setCachedProStatus(hasPro);
      return hasPro;
    } catch {
      // Fall through to cached state
    }
  }

  // 2. Demo/missing keys FAIL CLOSED (audit F6): a production build
  // that shipped without real RevenueCat keys must not unlock Pro
  // for every install. The dev sandbox toggle only works in __DEV__
  // builds, where the cached flag is honoured for local testing.
  if (isDemoKey) {
    if (!__DEV__) return false;
    try {
      const raw = await SecureStore.getItemAsync(PRO_KEYCHAIN_KEY);
      return raw === 'true';
    } catch {
      return false;
    }
  }
  return getCachedProStatus();
}

export async function getProPackages(): Promise<ProPackageOption[]> {
  const fallbackOptions: ProPackageOption[] = [
    {
      identifier: 'monthly',
      title: 'Monthly Pro',
      priceString: '$2.99',
      period: 'per month',
    },
    {
      identifier: 'yearly',
      title: 'Annual Pro',
      priceString: '$19.99',
      period: 'per year',
      badge: 'Save 45%',
    },
    {
      identifier: 'lifetime',
      title: 'Lifetime Access',
      priceString: '$39.99',
      period: 'one-time payment',
      badge: 'Best Value',
    },
  ];

  if (!isInitialized) return fallbackOptions;

  try {
    const offerings = await Purchases.getOfferings();
    if (offerings.current && offerings.current.availablePackages.length > 0) {
      return offerings.current.availablePackages.map((pkg) => {
        let identifier: 'monthly' | 'yearly' | 'lifetime' = 'monthly';
        let badge: string | undefined;

        if (pkg.packageType === 'ANNUAL') {
          identifier = 'yearly';
          badge = 'Save 45%';
        } else if (pkg.packageType === 'LIFETIME') {
          identifier = 'lifetime';
          badge = 'Best Value';
        }

        return {
          identifier,
          title: pkg.product.title || `${identifier} Pro`,
          priceString: pkg.product.priceString,
          period: pkg.product.description || '',
          badge,
          rawPackage: pkg,
        };
      });
    }
  } catch (err) {
    console.warn('[purchaseService] getOfferings warning:', err);
  }

  return fallbackOptions;
}

export async function purchasePro(
  option: ProPackageOption
): Promise<{ success: boolean; error?: string }> {
  if (option.rawPackage && isInitialized) {
    try {
      const { customerInfo } = await Purchases.purchasePackage(option.rawPackage);
      const isPro = Boolean(customerInfo.entitlements.active[ENTITLEMENT_ID]);
      await setCachedProStatus(isPro);
      return { success: isPro };
    } catch (err: any) {
      if (err.userCancelled) {
        return { success: false, error: 'Purchase cancelled' };
      }
      return { success: false, error: err.message || 'Purchase failed' };
    }
  }

  // Demo / local sandbox fallback — development builds only. In
  // production a missing offering is an error, never a free unlock.
  if (!__DEV__) {
    return { success: false, error: 'Purchases are unavailable in this build.' };
  }
  await setCachedProStatus(true);
  return { success: true };
}

export async function restorePurchases(): Promise<{
  isPro: boolean;
  error?: string;
}> {
  if (!isInitialized) {
    const cached = await getCachedProStatus();
    return { isPro: cached };
  }

  try {
    const customerInfo = await Purchases.restorePurchases();
    const isPro = Boolean(customerInfo.entitlements.active[ENTITLEMENT_ID]);
    await setCachedProStatus(isPro);
    return { isPro };
  } catch (err: any) {
    return { isPro: false, error: err.message || 'Restore failed' };
  }
}

/** Developer sandbox helper to instantly toggle Pro status in testing */
export async function setDevProStatus(enabled: boolean): Promise<void> {
  await setCachedProStatus(enabled);
}
