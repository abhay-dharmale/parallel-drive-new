/**
 * batteryExemption.ts
 *
 * State-aware ask for a battery-optimisation exemption (Android).
 *
 * Why: on aggressive OEM builds (Vivo especially) the system kills the
 * app process — and with it the YouTube WebView — shortly after the
 * app is minimised, even while the location foreground service runs.
 * Audius survives because expo-audio owns a media foreground service;
 * the WebView has no such protection. Being exempt from battery
 * optimisation is the standard, user-consented way to keep a drive
 * (and its music) alive in the background.
 *
 * State-aware, not one-shot: the first version of this service asked
 * once per install and recorded that it HAD asked — but holding the
 * runtime permission is not the same as landing on the deviceidle
 * whitelist (a CPH2401 diagnostic had the permission granted, the app
 * still not whitelisted, and the once-per-install flag meant it was
 * never asked again). Now the actual state is checked with
 * expo-battery on every drive start: if optimisation is already off
 * for us, nothing happens; if it is still on, the ask repeats —
 * throttled to at most once per 24h so it can never become a nag. The
 * storage key is unchanged from the first version; its VALUE changed
 * from a boolean flag to the last-asked timestamp (a legacy 'true'
 * parses as NaN and is treated as "never asked", so upgraded installs
 * get exactly one fresh ask under the new rules). The timestamp is
 * written BEFORE the settings intent fires, so a failed or
 * interrupted intent still counts against the 24h budget.
 */

import { AppState, Linking, Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import Constants from 'expo-constants';
import * as Battery from 'expo-battery';

const BATTERY_EXEMPTION_ASKED_KEY = 'pd.batteryExemptionAsked.v1';
const ASK_THROTTLE_MS = 24 * 60 * 60 * 1000;

/** `stillDriving`: checked right before opening system settings. */
export async function maybeRequestBatteryExemption(
  stillDriving: () => boolean
): Promise<void> {
  try {
    if (Platform.OS !== 'android') return;

    // Ask only when optimisation is ACTUALLY still enabled for us.
    // (expo-battery resolves true when the app is NOT on the
    // deviceidle whitelist.)
    const optimizationEnabled = await Battery.isBatteryOptimizationEnabledAsync();
    if (!optimizationEnabled) return;

    const lastAskedRaw = await AsyncStorage.getItem(BATTERY_EXEMPTION_ASKED_KEY);
    const lastAskedAt = lastAskedRaw ? Number(lastAskedRaw) : NaN;
    // A time in the future (the clock was wrong then) does not count.
    const sinceAsked = Date.now() - lastAskedAt;
    if (sinceAsked >= 0 && sinceAsked < ASK_THROTTLE_MS) {
      return;
    }

    // Timestamp first, intent second: if the settings screen fails to
    // open (some OEM builds route this action oddly), the attempt
    // still counts, so the user is never re-asked inside 24h.
    await AsyncStorage.setItem(BATTERY_EXEMPTION_ASKED_KEY, String(Date.now()));

    // Let foreground location + notification permission prompts settle before
    // opening Android's System Settings over the app on first drive start.
    await new Promise<void>((resolve) => setTimeout(resolve, 3500));

    // If the user minimised during the settle wait, do NOT pop
    // system settings over whatever app they switched to. The
    // timestamp is already written, so this attempt counts against
    // the 24h budget and the ask retries at a later drive start.
    if (AppState.currentState !== 'active' || !stillDriving()) return;
    // The user may have granted the exemption from settings during
    // the wait (or a permission prompt flow) — re-check the real
    // state before firing the intent.
    if (!(await Battery.isBatteryOptimizationEnabledAsync())) return;

    const packageName = Constants.expoConfig?.android?.package;
    if (!packageName) return;

    await Linking.sendIntent('android.settings.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS', [
      { key: 'data', value: `package:${packageName}` },
    ]);
  } catch {
    // Best-effort only: a missing exemption must never block or break
    // drive start. Foreground tracking and Audius playback are
    // unaffected either way.
  }
}
