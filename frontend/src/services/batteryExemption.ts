/**
 * batteryExemption.ts
 *
 * One-time ask for a battery-optimisation exemption (Android).
 *
 * Why: on aggressive OEM builds (Vivo especially) the system kills the
 * app process — and with it the YouTube WebView — shortly after the
 * app is minimised, even while the location foreground service runs.
 * Audius survives because expo-audio owns a media foreground service;
 * the WebView has no such protection. Being exempt from battery
 * optimisation is the standard, user-consented way to keep a drive
 * (and its music) alive in the background.
 *
 * The ask happens at drive start — the one moment the user expects
 * system prompts — and at most once per install: the flag is written
 * BEFORE the settings intent fires, so a failed or interrupted intent
 * can never turn into a nag on every drive.
 */

import { Linking, Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import Constants from 'expo-constants';

const BATTERY_EXEMPTION_ASKED_KEY = 'pd.batteryExemptionAsked.v1';

export async function maybeRequestBatteryExemption(): Promise<void> {
  try {
    if (Platform.OS !== 'android') return;

    const alreadyAsked = await AsyncStorage.getItem(BATTERY_EXEMPTION_ASKED_KEY);
    if (alreadyAsked) return;

    // Flag first, intent second: if the settings screen fails to open
    // (some OEM builds route this action oddly), the user is still
    // never asked twice.
    await AsyncStorage.setItem(BATTERY_EXEMPTION_ASKED_KEY, 'true');

    // Let foreground location + notification permission prompts settle before
    // opening Android's System Settings over the app on first drive start.
    await new Promise<void>((resolve) => setTimeout(resolve, 3500));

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
