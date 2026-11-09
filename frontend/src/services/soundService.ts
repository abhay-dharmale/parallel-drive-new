/**
 * soundService.ts
 *
 * Dedicated lightweight sound cue service for driving vibes and alerts.
 * Uses bundled local WAV cues with a single shared player, volume control,
 * and user preference toggle.
 *
 * Guarantees:
 * - Local bundled assets (zero network latency).
 * - User on/off preference stored in AsyncStorage.
 * - Single player instance (no resource leaks, no overlapping chaos).
 * - Safe error handling (if audio fails, vibe delivery is unaffected).
 */
import { createAudioPlayer, AudioPlayer } from 'expo-audio';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { NativeModules, Platform } from 'react-native';

const { NotificationSoundModule } = NativeModules;

export type VibeCategory =
  | 'jamming'
  | 'fuel'
  | 'stop'
  | 'coffee'
  | 'food'
  | 'friendly'
  | 'general';

const VIBE_SOUNDS_KEY = '@parallel_drive_vibe_sounds_enabled';
const NOTIFICATION_PREFS_KEY = '@parallel_drive_notification_preferences_v2';

// Bundled sound asset map
const SOUND_ASSETS: Record<string, number> = {
  jamming: require('../../assets/sounds/jamming.wav'),
  fuel: require('../../assets/sounds/fuel.wav'),
  stop: require('../../assets/sounds/stop.wav'),
  coffee: require('../../assets/sounds/coffee.wav'),
  food: require('../../assets/sounds/coffee.wav'),
  friendly: require('../../assets/sounds/friendly.wav'),
  general: require('../../assets/sounds/friendly.wav'),
};

let cuePlayer: AudioPlayer | null = null;
let soundsEnabledCache: boolean | null = null;

/**
 * Determine sound category from emoji or message
 */
export function categorizeVibe(emoji?: string, text?: string): VibeCategory {
  if (emoji) {
    if (emoji === '🎶' || emoji === '⚡' || emoji === '🔥') return 'jamming';
    if (emoji === '⛽' || emoji === '⚠️' || emoji === '🚨') return 'fuel';
    if (emoji === '🛑' || emoji === '🏁' || emoji === '📍' || emoji === '✋') return 'stop';
    if (emoji === '☕') return 'coffee';
    if (emoji === '🍔' || emoji === '🚻') return 'food';
    if (emoji === '👋' || emoji === '❤️' || emoji === '😂' || emoji === '👍') return 'friendly';
  }
  if (text) {
    const lower = text.toLowerCase();
    if (lower.includes('fuel') || lower.includes('gas') || lower.includes('alert')) return 'fuel';
    if (lower.includes('stop') || lower.includes('pit') || lower.includes('pull over')) return 'stop';
    if (lower.includes('coffee') || lower.includes('cafe')) return 'coffee';
    if (lower.includes('food') || lower.includes('eat') || lower.includes('hungry')) return 'food';
    if (lower.includes('jam') || lower.includes('music') || lower.includes('song')) return 'jamming';
  }
  return 'general';
}

/**
 * Check if vibe/notification sound cues are enabled (with centralized preference integration)
 */
export async function isVibeSoundsEnabled(): Promise<boolean> {
  try {
    const rawPrefs = await AsyncStorage.getItem(NOTIFICATION_PREFS_KEY);
    if (rawPrefs) {
      const parsed = JSON.parse(rawPrefs);
      const isSoundOn = parsed.soundEnabled ?? true;
      const isVibeCategoryOn = parsed.categories?.vibe ?? true;
      soundsEnabledCache = Boolean(isSoundOn && isVibeCategoryOn);
      return soundsEnabledCache;
    }

    if (soundsEnabledCache !== null) return soundsEnabledCache;

    const stored = await AsyncStorage.getItem(VIBE_SOUNDS_KEY);
    soundsEnabledCache = stored === null ? true : stored === 'true';
  } catch {
    soundsEnabledCache = true;
  }
  return soundsEnabledCache ?? true;
}

/**
 * Update vibe sound cues preference
 */
export async function setVibeSoundsEnabled(enabled: boolean): Promise<void> {
  soundsEnabledCache = enabled;
  try {
    await AsyncStorage.setItem(VIBE_SOUNDS_KEY, enabled ? 'true' : 'false');
  } catch {
    // Ignore storage errors
  }
}

/**
 * Play a sound cue for a vibe or notification event.
 * On Android, uses native NotificationSoundModule to route through USAGE_NOTIFICATION,
 * respecting the device's Notification Volume slider rather than Media volume.
 */
export async function playVibeSound(category: VibeCategory): Promise<void> {
  try {
    const enabled = await isVibeSoundsEnabled();
    if (!enabled) return;

    // 1. Android native notification audio stream (respects notification volume)
    if (Platform.OS === 'android' && NotificationSoundModule?.playNotificationSound) {
      try {
        const played = await NotificationSoundModule.playNotificationSound(category);
        if (played) return;
      } catch (nativeErr) {
        console.warn('[soundService] Native notification sound fallback:', nativeErr);
      }
    }

    // 2. Fallback / iOS playback using bundled assets
    const asset = SOUND_ASSETS[category] || SOUND_ASSETS.general;
    if (!asset) return;

    // Clean up previous cue player to avoid overlaps
    if (cuePlayer) {
      try {
        cuePlayer.pause();
        cuePlayer.remove();
      } catch {
        // Ignore removal error
      }
      cuePlayer = null;
    }

    cuePlayer = createAudioPlayer(asset, { updateInterval: 500 });
    cuePlayer.volume = 0.65; // Pleasant non-startling volume
    cuePlayer.play();
  } catch (err) {
    // Non-fatal — log and continue
    console.warn('[soundService] playVibeSound non-fatal error:', (err as Error).message);
  }
}

/**
 * Clean up cue player on session exit
 */
export function cleanupVibeSounds(): void {
  if (cuePlayer) {
    try {
      cuePlayer.pause();
      cuePlayer.remove();
    } catch {
      // Ignore
    }
    cuePlayer = null;
  }
}
