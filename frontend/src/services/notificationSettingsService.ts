/**
 * notificationSettingsService.ts
 *
 * Centralized notification preferences, sound cue dispatch, and haptic engine.
 * Supports global sound/vibration toggles, named haptic presets (light, medium, strong),
 * per-category alert preferences, and persistence via AsyncStorage.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Haptics from 'expo-haptics';
import { Vibration, Platform, NativeModules } from 'react-native';
import { playVibeSound, VibeCategory } from './soundService';

const { NotificationSoundModule } = NativeModules;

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

const copyPreferences = (prefs: NotificationPreferences): NotificationPreferences => ({
  ...prefs,
  categories: { ...prefs.categories },
});

/** Stored preferences; anything missing or damaged is its default. */
function sanitizePreferences(stored: unknown): NotificationPreferences {
  const raw = (stored ?? {}) as Partial<Record<keyof NotificationPreferences, unknown>>;
  const categories = (raw.categories ?? {}) as Partial<Record<NotificationCategory, unknown>>;
  const flag = (value: unknown) => (typeof value === 'boolean' ? value : true);
  const strength = raw.vibrationStrength;
  return {
    inAppNotificationsEnabled: flag(raw.inAppNotificationsEnabled),
    soundEnabled: flag(raw.soundEnabled),
    vibrationEnabled: flag(raw.vibrationEnabled),
    vibrationStrength:
      strength === 'light' || strength === 'medium' || strength === 'strong'
        ? strength
        : DEFAULT_NOTIFICATION_PREFERENCES.vibrationStrength,
    categories: {
      session: flag(categories.session),
      route: flag(categories.route),
      music: flag(categories.music),
      vibe: flag(categories.vibe),
      network: flag(categories.network),
    },
  };
}

/**
 * Loads stored notification preferences with migration fallback
 */
export async function getNotificationPreferences(): Promise<NotificationPreferences> {
  if (cachedPreferences) return copyPreferences(cachedPreferences);

  try {
    const raw = await AsyncStorage.getItem(NOTIFICATION_PREFERENCES_KEY);
    // A choice saved while this read was pending is newer.
    cachedPreferences = cachedPreferences ?? sanitizePreferences(raw ? JSON.parse(raw) : null);
    return copyPreferences(cachedPreferences);
  } catch (err) {
    console.warn('[notificationSettings] Failed to load preferences from storage:', err);
  }

  cachedPreferences = cachedPreferences ?? copyPreferences(DEFAULT_NOTIFICATION_PREFERENCES);
  return copyPreferences(cachedPreferences);
}

/**
 * Saves and broadcasts updated notification preferences
 */
export async function saveNotificationPreferences(
  prefs: NotificationPreferences
): Promise<void> {
  cachedPreferences = copyPreferences(prefs);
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
 * Triggers physical vibration feedback based on the selected strength preset.
 * On Android, uses native Vibrator service to bypass touch-feedback OS toggles and provide
 * solid, palpable vibration. On iOS, uses Expo Haptics.
 */
export async function triggerHaptic(strength?: VibrationStrength, force = false): Promise<void> {
  const prefs = cachedPreferences ?? (await getNotificationPreferences());
  if (!force && !prefs.vibrationEnabled) {
    return;
  }
  const effectiveStrength = strength ?? prefs.vibrationStrength ?? 'medium';

  // 1. Android: use direct native Vibrator via NotificationSoundModule
  if (Platform.OS === 'android') {
    if (NotificationSoundModule?.vibrateDevice) {
      try {
        const handled = await NotificationSoundModule.vibrateDevice(effectiveStrength);
        if (handled) return;
      } catch (err) {
        console.warn('[notificationSettings] Native vibration error, falling back:', err);
      }
    }
    // Fallback to React Native Vibration with distinct pattern
    if (effectiveStrength === 'light') {
      Vibration.vibrate(25);
    } else if (effectiveStrength === 'medium') {
      Vibration.vibrate(60);
    } else {
      Vibration.vibrate([0, 90, 60, 140]);
    }
    return;
  }

  // 2. iOS: use Expo Haptics with fallback to Vibration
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
    const ms = effectiveStrength === 'light' ? 50 : effectiveStrength === 'medium' ? 100 : 200;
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

