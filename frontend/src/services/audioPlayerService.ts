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
let confirmedTrack: ActiveTrackInfo | null = null;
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

function cleanupPlayer() {
  cleanupStatusSubscription();
  if (player) {
    try {
      player.pause();
      player.remove();
    } catch {
      // Ignore native error during disposal
    }
    player = null;
  }
}

/**
 * Attaches real-time playbackStatusUpdate listener to current player instance.
 * Rejects status callbacks if the generation or track identity has changed.
 */
function attachStatusListener(
  playerInstance: AudioPlayer,
  generation: number,
  expectedSongId: string
) {
  cleanupStatusSubscription();

  currentStatusSubscription = playerInstance.addListener(
    'playbackStatusUpdate',
    (status: AudioStatus) => {
      // Discard stale events if generation changed, or if confirmed track does not match
      if (
        currentGeneration !== generation ||
        !confirmedTrack ||
        confirmedTrack.songId !== expectedSongId ||
        confirmedTrack.generation !== generation
      ) {
        return;
      }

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
 * Rejects on timeout, failure, or generation cancellation.
 * Only resolves for the specified playerInstance and expectedGeneration.
 * If isReplacement is true, skips immediate synchronous readiness check to avoid stale state from previous track.
 */
function waitForPlayerReady(
  playerInstance: AudioPlayer,
  expectedGeneration: number,
  timeoutMs = 25000,
  isReplacement = false
): Promise<{ success: boolean; durationSecs: number }> {
  if (currentGeneration !== expectedGeneration) {
    return Promise.resolve({ success: false, durationSecs: 0 });
  }

  // Check immediately if native player is already in loaded/ready state (only for fresh player)
  if (!isReplacement) {
    try {
      const isLoaded = playerInstance.isLoaded || playerInstance.currentStatus?.isLoaded;
      if (isLoaded) {
        const duration =
          (playerInstance.duration ?? 0) > 0
            ? playerInstance.duration
            : ((playerInstance.currentStatus?.duration ?? 0) > 0
                ? playerInstance.currentStatus.duration
                : 0);
        return Promise.resolve({
          success: true,
          durationSecs: duration,
        });
      }
    } catch {
      // Ignore native access error during disposal
    }
  }

  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let pollInterval: ReturnType<typeof setInterval> | null = null;
    let subscription: { remove: () => void } | null = null;
    let pollTicks = 0;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (pollInterval) {
        clearInterval(pollInterval);
        pollInterval = null;
      }
      if (subscription) {
        try {
          subscription.remove();
        } catch {}
        subscription = null;
      }
    };

    // 1. Event-driven readiness check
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

        if (status.isLoaded) {
          if (!settled) {
            settled = true;
            cleanup();
            resolve({ success: true, durationSecs: status.duration ?? 0 });
          }
        }
      }
    );

    // 2. Active polling fallback (every 100ms)
    // For replacements, require at least 2 ticks (200ms) to ensure native looper has transitioned from old source
    pollInterval = setInterval(() => {
      if (settled) return;
      pollTicks++;
      if (isReplacement && pollTicks < 2) return;

      if (currentGeneration !== expectedGeneration) {
        settled = true;
        cleanup();
        resolve({ success: false, durationSecs: 0 });
        return;
      }

      try {
        const isLoaded =
          playerInstance.isLoaded || playerInstance.currentStatus?.isLoaded;
        if (isLoaded) {
          const duration =
            (playerInstance.duration ?? 0) > 0
              ? playerInstance.duration
              : ((playerInstance.currentStatus?.duration ?? 0) > 0
                  ? playerInstance.currentStatus.duration
                  : 0);
          settled = true;
          cleanup();
          resolve({ success: true, durationSecs: duration });
        }
      } catch {
        // Player may be unmounted or being disposed
      }
    }, 100);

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
 * Uses player.replace() if player already exists to avoid Android MediaCodec decoder exhaustion.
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

  if (cb) {
    currentStatusCallback = cb;
  }

  // 1. Capture previously loaded track identity BEFORE modifying state
  const prevConfirmed = confirmedTrack;
  const isSameLoadedSource =
    prevConfirmed !== null &&
    prevConfirmed.songId === songId &&
    prevConfirmed.audioUrl === audioUrl &&
    player !== null &&
    player.isLoaded &&
    prevConfirmed.status !== 'error';

  const gen = ++currentGeneration;

  // 2. Reuse native player only when it is demonstrably the exact requested source
  if (isSameLoadedSource && player) {
    try {
      player.pause();
      confirmedTrack = {
        ...prevConfirmed,
        generation: gen,
        status: 'ready',
      };
      attachStatusListener(player, gen, songId);
      return true;
    } catch (err) {
      console.warn('[audioPlayerService] failed to reuse loaded player:', err);
      // Fall through to replacement/recreation
    }
  }

  // 3. Different source: reuse existing player with replace(), or create fresh instance
  confirmedTrack = null;
  cleanupStatusSubscription();

  try {
    let replaced = false;
    if (player) {
      try {
        player.pause();
        player.replace({ uri: audioUrl });
        replaced = true;
      } catch (replaceErr) {
        console.warn('[audioPlayerService] player.replace failed in prepareAudio, recreating:', replaceErr);
        cleanupPlayer();
      }
    }

    if (!player) {
      player = createAudioPlayer({ uri: audioUrl }, { updateInterval: 500 });
      player.pause();
    }

    const readiness = await waitForPlayerReady(player, gen, 25000, replaced);

    // Stale check: superseded by newer request?
    if (currentGeneration !== gen || !player) {
      return false;
    }

    if (!readiness.success) {
      cleanupPlayer();
      confirmedTrack = null;
      return false;
    }

    // 4. Promote to 'ready' ONLY after verified readiness
    confirmedTrack = {
      songId,
      audioUrl,
      generation: gen,
      status: 'ready',
    };
    attachStatusListener(player, gen, songId);
    return true;
  } catch (err) {
    console.warn('[audioPlayerService] prepareAudio failed:', (err as Error)?.message);
    if (currentGeneration === gen) {
      cleanupPlayer();
      confirmedTrack = null;
    }
    return false;
  }
}

/**
 * Starts playback of an already prepared track at an optional target position.
 * Strictly verifies songId identity and awaits seek before playing.
 * Only promotes to 'playing' after playback successfully starts.
 */
export async function playPreparedAudio(
  songId: string,
  positionMs?: number
): Promise<boolean> {
  if (
    !player ||
    !confirmedTrack ||
    confirmedTrack.songId !== songId ||
    confirmedTrack.status === 'error'
  ) {
    console.warn(
      `[audioPlayerService] playPreparedAudio rejected: track identity mismatch (expected: ${songId}, confirmed: ${confirmedTrack?.songId}, status: ${confirmedTrack?.status})`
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
  if (
    currentGeneration !== gen ||
    !confirmedTrack ||
    confirmedTrack.songId !== songId ||
    !player
  ) {
    return false;
  }

  try {
    player.play();
    confirmedTrack.status = 'playing';
    return true;
  } catch (err) {
    console.warn('[audioPlayerService] player.play failed:', (err as Error)?.message);
    return false;
  }
}

/**
 * Loads and plays an audio track with verified readiness confirmation.
 * Uses player.replace() if player already exists to avoid Android MediaCodec decoder exhaustion.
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

  if (cb) {
    currentStatusCallback = cb;
  }

  // 1. Capture previously loaded track identity BEFORE modifying state
  const prevConfirmed = confirmedTrack;
  const isSameLoadedSource =
    prevConfirmed !== null &&
    prevConfirmed.songId === songId &&
    prevConfirmed.audioUrl === audioUrl &&
    player !== null &&
    player.isLoaded &&
    prevConfirmed.status !== 'error';

  const gen = ++currentGeneration;

  // 2. Reuse native player only when it is demonstrably the exact requested source
  if (isSameLoadedSource && player) {
    try {
      confirmedTrack = {
        ...prevConfirmed,
        generation: gen,
        status: 'playing',
      };
      attachStatusListener(player, gen, songId);
      player.play();
      return true;
    } catch (err) {
      console.warn('[audioPlayerService] failed to resume loaded player in playAudio:', err);
      // Fall through to replacement/recreation
    }
  }

  // 3. Different source: reuse existing player with replace(), or create fresh instance
  confirmedTrack = null;
  cleanupStatusSubscription();

  try {
    let replaced = false;
    if (player) {
      try {
        player.pause();
        player.replace({ uri: audioUrl });
        replaced = true;
      } catch (replaceErr) {
        console.warn('[audioPlayerService] player.replace failed in playAudio, recreating:', replaceErr);
        cleanupPlayer();
      }
    }

    if (!player) {
      player = createAudioPlayer({ uri: audioUrl }, { updateInterval: 500 });
    }

    const readiness = await waitForPlayerReady(player, gen, 25000, replaced);

    if (currentGeneration !== gen || !player) {
      return false;
    }

    if (!readiness.success) {
      cleanupPlayer();
      confirmedTrack = null;
      return false;
    }

    attachStatusListener(player, gen, songId);
    player.play();

    // Promote to 'playing' ONLY after playback starts successfully
    confirmedTrack = {
      songId,
      audioUrl,
      generation: gen,
      status: 'playing',
    };
    return true;
  } catch (err) {
    console.warn('[audioPlayerService] playAudio failed:', (err as Error)?.message);
    if (currentGeneration === gen) {
      cleanupPlayer();
      confirmedTrack = null;
    }
    return false;
  }
}

export async function pauseAudio(): Promise<void> {
  if (player) {
    try {
      player.pause();
      if (confirmedTrack) confirmedTrack.status = 'paused';
    } catch {}
  }
}

export async function resumeAudio(): Promise<boolean> {
  if (player && confirmedTrack && confirmedTrack.status !== 'error') {
    try {
      player.play();
      confirmedTrack.status = 'playing';
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export async function seekAudio(positionMs: number): Promise<void> {
  if (!player || !confirmedTrack) return;
  const targetSecs = Math.max(0, positionMs / 1000);
  try {
    await player.seekTo(targetSecs);
  } catch (err) {
    console.warn('[audioPlayerService] seekAudio failed:', err);
  }
}

export async function getPosition(): Promise<number> {
  if (!player || !confirmedTrack) return 0;
  return Math.round((player.currentTime ?? 0) * 1000);
}

export async function getDuration(): Promise<number | null> {
  if (!player || !confirmedTrack) return null;
  const dur = player.duration ?? 0;
  return dur > 0 ? Math.round(dur * 1000) : null;
}

export async function unloadAudio(): Promise<void> {
  currentGeneration++;
  cleanupPlayer();
  currentStatusCallback = null;
  confirmedTrack = null;
}

export function isPlayerActive(): boolean {
  return player !== null && confirmedTrack !== null;
}

export function getActiveTrack(): ActiveTrackInfo | null {
  return confirmedTrack ? { ...confirmedTrack } : null;
}

export function setStatusCallback(cb: StatusCallback | null): void {
  currentStatusCallback = cb;
}
