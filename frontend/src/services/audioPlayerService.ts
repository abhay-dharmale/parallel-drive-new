/**
 * audioPlayerService.ts
 *
 * Authoritative imperative audio service using expo-audio (SDK 55+ new architecture).
 * Provides a single shared player instance with strict track identity, generation
 * tracking, deterministic readiness confirmation, and awaited seek operations.
 *
 * Guarantees:
 * - Loaded track identity is explicitly tracked with songId, audioUrl, and generation.
 * - Readiness resolves ONLY when the native player reports loaded status with valid duration.
 * - Timeouts reject readiness (never false-positive success).
 * - Asynchronous seeks are fully awaited before playback starts.
 * - Stale async completions are discarded using generation tokens.
 * - Native event listeners and intervals are strictly cleaned up.
 */
import {
  createAudioPlayer,
  setAudioModeAsync,
  AudioPlayer,
  AudioStatus,
} from 'expo-audio';
import NetInfo from '@react-native-community/netinfo';

export type StatusCallback = (status: {
  isLoaded: boolean;
  playing: boolean;
  positionMillis: number;
  durationMillis: number;
  didJustFinish: boolean;
}) => void;

export interface ActiveTrackInfo {
  songId: string;
  audioUrl: string;
  generation: number;
  status: 'loading' | 'ready' | 'playing' | 'paused' | 'error';
}

// ─── Module State ─────────────────────────────────────────────────────────────
let player: AudioPlayer | null = null;
let activeTrack: ActiveTrackInfo | null = null;
let currentGeneration = 0;

let currentStatusSubscription: { remove: () => void } | null = null;
let currentStatusCallback: StatusCallback | null = null;

// ─── Internal Helpers ─────────────────────────────────────────────────────────

function cleanupStatusSubscription() {
  if (currentStatusSubscription) {
    try {
      currentStatusSubscription.remove();
    } catch {
      // Ignore cleanup error if already removed
    }
    currentStatusSubscription = null;
  }
}

/**
 * Attaches real-time playbackStatusUpdate listener to current player
 */
function attachStatusListener(playerInstance: AudioPlayer, generation: number) {
  cleanupStatusSubscription();

  currentStatusSubscription = playerInstance.addListener(
    'playbackStatusUpdate',
    (status: AudioStatus) => {
      if (currentGeneration !== generation || !activeTrack) return;

      if (currentStatusCallback && status.isLoaded) {
        currentStatusCallback({
          isLoaded: true,
          playing: status.playing ?? false,
          positionMillis: Math.round((status.currentTime ?? 0) * 1000),
          durationMillis: Math.round((status.duration ?? 0) * 1000),
          didJustFinish: status.didJustFinish ?? false,
        });
      }
    }
  );
}

/**
 * Observes actual native player status events to determine when the track is playable.
 * Rejects on timeout or generation cancellation.
 */
function waitForPlayerReady(
  playerInstance: AudioPlayer,
  expectedGeneration: number,
  timeoutMs = 8000
): Promise<{ success: boolean; durationSecs: number }> {
  // Check if player is already loaded and ready
  if (playerInstance.isLoaded && (playerInstance.duration ?? 0) > 0) {
    return Promise.resolve({
      success: true,
      durationSecs: playerInstance.duration ?? 0,
    });
  }

  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let subscription: { remove: () => void } | null = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (subscription) {
        try {
          subscription.remove();
        } catch {}
        subscription = null;
      }
    };

    subscription = playerInstance.addListener(
      'playbackStatusUpdate',
      (status: AudioStatus) => {
        if (currentGeneration !== expectedGeneration) {
          if (!settled) {
            settled = true;
            cleanup();
            resolve({ success: false, durationSecs: 0 });
          }
          return;
        }

        if (status.isLoaded && (status.duration ?? 0) > 0) {
          if (!settled) {
            settled = true;
            cleanup();
            resolve({ success: true, durationSecs: status.duration ?? 0 });
          }
        }
      }
    );

    timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanup();
        console.warn(
          `[audioPlayerService] track readiness timed out after ${timeoutMs}ms for gen ${expectedGeneration}`
        );
        resolve({ success: false, durationSecs: 0 });
      }
    }, timeoutMs);
  });
}

// ─── Audio Session ────────────────────────────────────────────────────────────

export async function configureAudioSession(): Promise<void> {
  await setAudioModeAsync({
    playsInSilentMode: true,
    shouldPlayInBackground: true,
    shouldRouteThroughEarpiece: false,
  });
}

export async function getAdaptiveQuality(): Promise<'high' | 'low'> {
  const net = await NetInfo.fetch();
  return net.type === 'cellular' ? 'low' : 'high';
}

// ─── Service API ──────────────────────────────────────────────────────────────

/**
 * Preloads and prepares an audio source in the background without starting playback.
 * Resolves ONLY when native player confirms it is loaded and ready.
 */
export async function prepareAudio(
  songIdOrUrl: string,
  audioUrlOrCb?: string | StatusCallback,
  onStatusUpdate?: StatusCallback
): Promise<boolean> {
  const songId = typeof audioUrlOrCb === 'string' ? songIdOrUrl : songIdOrUrl;
  const audioUrl = typeof audioUrlOrCb === 'string' ? audioUrlOrCb : songIdOrUrl;
  const cb = typeof audioUrlOrCb === 'function' ? audioUrlOrCb : onStatusUpdate;

  if (!songId || !audioUrl) return false;

  const gen = ++currentGeneration;
  activeTrack = {
    songId,
    audioUrl,
    generation: gen,
    status: 'loading',
  };

  if (cb) {
    currentStatusCallback = cb;
  }

  try {
    if (!player) {
      player = createAudioPlayer({ uri: audioUrl }, { updateInterval: 500 });
    } else if (
      activeTrack?.songId !== songId ||
      activeTrack?.audioUrl !== audioUrl ||
      !player.isLoaded
    ) {
      player.replace({ uri: audioUrl });
    }

    player.pause();

    const readiness = await waitForPlayerReady(player, gen, 8000);

    // Stale check
    if (currentGeneration !== gen || !activeTrack || activeTrack.songId !== songId) {
      return false;
    }

    if (!readiness.success) {
      activeTrack.status = 'error';
      return false;
    }

    activeTrack.status = 'ready';
    attachStatusListener(player, gen);
    return true;
  } catch (err) {
    console.warn('[audioPlayerService] prepareAudio failed:', (err as Error)?.message);
    if (activeTrack && activeTrack.generation === gen) {
      activeTrack.status = 'error';
    }
    return false;
  }
}

/**
 * Starts playback of an already prepared track at an optional target position.
 * Strictly verifies songId identity and awaits seek before playing.
 */
export async function playPreparedAudio(
  songId: string,
  positionMs?: number
): Promise<boolean> {
  if (!player || !activeTrack || activeTrack.songId !== songId) {
    console.warn(
      `[audioPlayerService] playPreparedAudio rejected: track identity mismatch (expected: ${songId}, active: ${activeTrack?.songId})`
    );
    return false;
  }

  const gen = currentGeneration;

  if (positionMs !== undefined && positionMs > 0) {
    const targetSecs = Math.max(0, positionMs / 1000);
    try {
      await player.seekTo(targetSecs);
    } catch (err) {
      console.warn('[audioPlayerService] seek before play error:', err);
    }
  }

  // Re-verify that the track was not replaced while seeking
  if (currentGeneration !== gen || !activeTrack || activeTrack.songId !== songId || !player) {
    return false;
  }

  try {
    player.play();
    activeTrack.status = 'playing';
    return true;
  } catch (err) {
    console.warn('[audioPlayerService] player.play failed:', (err as Error)?.message);
    return false;
  }
}

/**
 * Loads and plays an audio track from scratch with full readiness confirmation.
 */
export async function playAudio(
  songIdOrUrl: string,
  audioUrlOrCb?: string | StatusCallback,
  onStatusUpdate?: StatusCallback
): Promise<boolean> {
  const songId = typeof audioUrlOrCb === 'string' ? songIdOrUrl : songIdOrUrl;
  const audioUrl = typeof audioUrlOrCb === 'string' ? audioUrlOrCb : songIdOrUrl;
  const cb = typeof audioUrlOrCb === 'function' ? audioUrlOrCb : onStatusUpdate;

  if (!songId || !audioUrl) return false;

  const gen = ++currentGeneration;
  activeTrack = {
    songId,
    audioUrl,
    generation: gen,
    status: 'loading',
  };

  if (cb) {
    currentStatusCallback = cb;
  }

  try {
    if (!player) {
      player = createAudioPlayer({ uri: audioUrl }, { updateInterval: 500 });
    } else {
      player.replace({ uri: audioUrl });
    }

    const readiness = await waitForPlayerReady(player, gen, 8000);

    if (currentGeneration !== gen || !activeTrack || activeTrack.songId !== songId) {
      return false;
    }

    if (!readiness.success) {
      activeTrack.status = 'error';
      return false;
    }

    attachStatusListener(player, gen);
    player.play();
    activeTrack.status = 'playing';
    return true;
  } catch (err) {
    console.warn('[audioPlayerService] playAudio failed:', (err as Error)?.message);
    if (activeTrack && activeTrack.generation === gen) {
      activeTrack.status = 'error';
    }
    return false;
  }
}

export async function pauseAudio(): Promise<void> {
  if (player) {
    try {
      player.pause();
      if (activeTrack) activeTrack.status = 'paused';
    } catch {}
  }
}

export async function resumeAudio(): Promise<boolean> {
  if (player && activeTrack && activeTrack.status !== 'error') {
    try {
      player.play();
      activeTrack.status = 'playing';
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export async function seekAudio(positionMs: number): Promise<void> {
  if (!player) return;
  const targetSecs = Math.max(0, positionMs / 1000);
  try {
    await player.seekTo(targetSecs);
  } catch (err) {
    console.warn('[audioPlayerService] seekAudio failed:', err);
  }
}

export async function getPosition(): Promise<number> {
  if (!player) return 0;
  return Math.round((player.currentTime ?? 0) * 1000);
}

export async function getDuration(): Promise<number | null> {
  if (!player) return null;
  const dur = player.duration ?? 0;
  return dur > 0 ? Math.round(dur * 1000) : null;
}

export async function unloadAudio(): Promise<void> {
  currentGeneration++;
  cleanupStatusSubscription();
  currentStatusCallback = null;

  if (player) {
    try {
      player.pause();
      player.remove();
    } catch {}
    player = null;
  }
  activeTrack = null;
}

export function isPlayerActive(): boolean {
  return player !== null;
}

export function getActiveTrack(): ActiveTrackInfo | null {
  return activeTrack ? { ...activeTrack } : null;
}

export function setStatusCallback(cb: StatusCallback | null): void {
  currentStatusCallback = cb;
}
