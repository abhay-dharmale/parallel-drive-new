/**
 * audioPlayerService.ts
 *
 * Imperative audio service using expo-audio (new architecture, SDK 55+).
 * Provides a singleton player managed at module scope — one song plays at a time.
 * All playback status callbacks are delivered via the `onStatusUpdate` hook
 * registered at play time.
 */
import {
  createAudioPlayer,
  setAudioModeAsync,
  AudioPlayer,
} from 'expo-audio';
import NetInfo from '@react-native-community/netinfo';

// ─── Singleton player ─────────────────────────────────────────────────────────
// We use a single player instance and .replace() it when a new song is selected.
// This avoids the overhead of creating/destroying native objects on every track change.
let player: AudioPlayer | null = null;

// Callback stored so callers can react to position/playing changes.
type StatusCallback = (status: {
  isLoaded: boolean;
  playing?: boolean;
  positionMillis: number;
  durationMillis: number;
  didJustFinish?: boolean;
}) => void;
let statusInterval: ReturnType<typeof setInterval> | null = null;
let readyWaiters: Array<() => void> = [];

function clearStatusInterval() {
  if (statusInterval) {
    clearInterval(statusInterval);
    statusInterval = null;
  }
}

function resolveReadyWaiters() {
  const waiters = readyWaiters;
  readyWaiters = [];
  waiters.forEach((resolve) => resolve());
}

function waitForReady(timeoutMs = 7000): Promise<void> {
  if (player && (player.duration ?? 0) > 0) return Promise.resolve();
  return new Promise((resolve) => {
    readyWaiters.push(resolve);
    setTimeout(() => {
      const index = readyWaiters.indexOf(resolve);
      if (index >= 0) readyWaiters.splice(index, 1);
      resolve();
    }, timeoutMs);
  });
}

function startStatusInterval(cb: StatusCallback) {
  clearStatusInterval();
  statusInterval = setInterval(() => {
    if (!player) { clearStatusInterval(); return; }

    const positionSecs  = player.currentTime ?? 0;
    const durationSecs  = player.duration  ?? 0;
    const isPlaying     = player.playing   ?? false;
    const isLoaded      = durationSecs > 0;
    if (isLoaded) resolveReadyWaiters();

    cb({
      isLoaded,
      playing:        isPlaying,
      positionMillis: Math.round(positionSecs  * 1000),
      durationMillis: Math.round(durationSecs  * 1000),
      didJustFinish:  isLoaded && !isPlaying && positionSecs >= durationSecs - 0.1 && positionSecs > 0,
    });
  }, 1000);
}

// ─── Audio session ────────────────────────────────────────────────────────────

/**
 * Configure audio session once on app start:
 * background playback + silence-mode override.
 */
export async function configureAudioSession(): Promise<void> {
  await setAudioModeAsync({
    playsInSilentMode:    true,   // plays even if ringer switch is off (iOS)
    shouldPlayInBackground: true, // keeps playing when screen turns off
    shouldRouteThroughEarpiece: false,
  });
}

// ─── Network quality ──────────────────────────────────────────────────────────

export async function getAdaptiveQuality(): Promise<'high' | 'low'> {
  const net = await NetInfo.fetch();
  return net.type === 'cellular' ? 'low' : 'high';
}

// ─── Playback controls ────────────────────────────────────────────────────────

/**
 * Prepare an audio URL in the background without starting playback immediately.
 * Used by the sync handshake to preload audio before startAt.
 */
export async function prepareAudio(
  audioUrl: string,
  onStatusUpdate?: StatusCallback
): Promise<void> {
  if (!player) {
    player = createAudioPlayer({ uri: audioUrl }, { updateInterval: 1000 });
  } else {
    player.replace({ uri: audioUrl });
  }
  player.pause();
  await waitForReady();
  if (onStatusUpdate) {
    startStatusInterval(onStatusUpdate);
  }
}

/**
 * Start playback of prepared audio at an optional target position.
 */
export async function playPreparedAudio(positionMs?: number): Promise<void> {
  if (!player) return;
  if (positionMs !== undefined && positionMs > 0) {
    player.seekTo(positionMs / 1000);
  }
  player.play();
}

/**
 * Load and play an audio URL from scratch.
 * Replaces the current track if one is already loaded.
 */
export async function playAudio(
  audioUrl: string,
  onStatusUpdate?: StatusCallback
): Promise<void> {
  // Create singleton player on first call
  if (!player) {
    player = createAudioPlayer({ uri: audioUrl }, { updateInterval: 1000 });
  } else {
    // Replace source without destroying the native player object
    player.replace({ uri: audioUrl });
  }

  player.play();
  await waitForReady();

  if (onStatusUpdate) {
    startStatusInterval(onStatusUpdate);
  }
}

export async function pauseAudio(): Promise<void> {
  if (player) player.pause();
}

export async function resumeAudio(): Promise<void> {
  if (player) player.play();
}

/**
 * Seek to a position in milliseconds.
 */
export async function seekAudio(positionMs: number): Promise<void> {
  if (player) player.seekTo(positionMs / 1000);
}

/**
 * Get current playback position in milliseconds.
 */
export async function getPosition(): Promise<number> {
  if (!player) return 0;
  return Math.round((player.currentTime ?? 0) * 1000);
}

/**
 * Get total duration in milliseconds, or null if not loaded.
 */
export async function getDuration(): Promise<number | null> {
  if (!player) return null;
  const dur = player.duration ?? 0;
  return dur > 0 ? Math.round(dur * 1000) : null;
}

/**
 * Stop playback and release resources.
 * Must be called when session ends to free native audio session.
 */
export async function unloadAudio(): Promise<void> {
  clearStatusInterval();
  if (player) {
    try {
      player.pause();
      player.remove();
    } catch {
      // Ignore — player may already be in error state
    }
    player = null;
  }
}

/**
 * Returns true if a player is currently active (not necessarily playing).
 */
export function isPlayerActive(): boolean {
  return player !== null;
}
