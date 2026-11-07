/**
 * notificationSettingsService.ts
 *
 * Centralized notification preferences, sound cue dispatch, and haptic engine.
 * Supports global sound/vibration toggles, named haptic presets (light, medium, strong),
 * per-category alert preferences, and persistence via AsyncStorage.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Haptics from 'expo-haptics';
import { Vibration, Platform } from 'react-native';
import { playVibeSound, VibeCategory } from './soundService';

export type VibrationStrength = 'light' | 'medium' | 'strong';
export type NotificationCategory = 'session' | 'route' | 'music' | 'vibe' | 'network';

export interface NotificationPreferences {
  inAppNotificationsEnabled: boolean;
  soundEnabled: boolean;
  vibrationEnabled: boolean;
  vibrationStrength: VibrationStrength;
  categories: Record<NotificationCategory, boolean>;
}

export const NOTIFICATION_PREFERENCES_KEY = '@parallel_drive_notification_preferences_v2';

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  inAppNotificationsEnabled: true,
  soundEnabled: true,
  vibrationEnabled: true,
  vibrationStrength: 'medium',
  categories: {
    session: true,
    route: true,
    music: true,
    vibe: true,
    network: true,
  },
};

let cachedPreferences: NotificationPreferences | null = null;
const preferenceListeners = new Set<(prefs: NotificationPreferences) => void>();

/**
 * Loads stored notification preferences with migration fallback
 */
export async function getNotificationPreferences(): Promise<NotificationPreferences> {
  if (cachedPreferences) return { ...cachedPreferences };

  try {
    const raw = await AsyncStorage.getItem(NOTIFICATION_PREFERENCES_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      cachedPreferences = {
        inAppNotificationsEnabled: parsed.inAppNotificationsEnabled ?? true,
        soundEnabled: parsed.soundEnabled ?? true,
        vibrationEnabled: parsed.vibrationEnabled ?? true,
        vibrationStrength: parsed.vibrationStrength ?? 'medium',
        categories: {
          session: parsed.categories?.session ?? true,
          route: parsed.categories?.route ?? true,
          music: parsed.categories?.music ?? true,
          vibe: parsed.categories?.vibe ?? true,
          network: parsed.categories?.network ?? true,
        },
      };
      return { ...cachedPreferences };
    }
  } catch (err) {
    console.warn('[notificationSettings] Failed to load preferences from storage:', err);
  }

  cachedPreferences = { ...DEFAULT_NOTIFICATION_PREFERENCES };
  return { ...cachedPreferences };
}

/**
 * Saves and broadcasts updated notification preferences
 */
export async function saveNotificationPreferences(
  prefs: NotificationPreferences
): Promise<void> {
  cachedPreferences = { ...prefs };
  try {
    await AsyncStorage.setItem(NOTIFICATION_PREFERENCES_KEY, JSON.stringify(prefs));
  } catch (err) {
    console.warn('[notificationSettings] Failed to save preferences to storage:', err);
  }

  // Notify active subscribers
  for (const listener of preferenceListeners) {
    try {
      listener({ ...prefs });
    } catch {}
  }
}

/**
 * Subscribes to preference changes
 */
export function addPreferencesListener(
  listener: (prefs: NotificationPreferences) => void
): () => void {
  preferenceListeners.add(listener);
  return () => {
    preferenceListeners.delete(listener);
  };
}

/**
 * Triggers haptic feedback based on the selected strength preset using Expo Haptics
 * with graceful fallback to React Native Vibration.
 */
export async function triggerHaptic(strength?: VibrationStrength): Promise<void> {
  const effectiveStrength = strength ?? cachedPreferences?.vibrationStrength ?? 'medium';

  try {
    switch (effectiveStrength) {
      case 'light':
        await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        break;
      case 'medium':
        await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
        break;
      case 'strong':
        await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy);
        break;
    }
  } catch {
    // Fallback if native haptics is unsupported
    const ms = effectiveStrength === 'light' ? 25 : effectiveStrength === 'medium' ? 50 : 90;
    Vibration.vibrate(ms);
  }
}

/**
 * Centralized notification feedback trigger (Sound + Haptics).
 * Strictly checks per-category and global settings before playing.
 */
export async function triggerNotificationFeedback(
  category: NotificationCategory | 'app' | 'info' | 'destination',
  isCritical = false
): Promise<void> {
  const prefs = await getNotificationPreferences();

  // Normalize category
  let mappedCategory: NotificationCategory = 'session';
  if (category === 'route' || category === 'destination') {
    mappedCategory = 'route';
  } else if (category === 'music') {
    mappedCategory = 'music';
  } else if (category === 'vibe') {
    mappedCategory = 'vibe';
  } else if (category === 'network') {
    mappedCategory = 'network';
  } else {
    mappedCategory = 'session';
  }

  // Check if category is enabled (critical alerts always play unless sound/vibe disabled globally)
  const isCategoryEnabled = isCritical || (prefs.categories[mappedCategory] ?? true);
  if (!isCategoryEnabled) return;

  // 1. Vibration
  if (prefs.vibrationEnabled) {
    triggerHaptic(prefs.vibrationStrength).catch(() => {});
  }

  // 2. Sound
  if (prefs.soundEnabled) {
    let soundCue: VibeCategory = 'friendly';
    switch (mappedCategory) {
      case 'route':
        soundCue = 'fuel';
        break;
      case 'music':
        soundCue = 'jamming';
        break;
      case 'vibe':
        soundCue = 'friendly';
        break;
      case 'network':
        soundCue = 'stop';
        break;
      case 'session':
      default:
        soundCue = isCritical ? 'stop' : 'friendly';
        break;
    }
    playVibeSound(soundCue).catch(() => {});
  }
}

