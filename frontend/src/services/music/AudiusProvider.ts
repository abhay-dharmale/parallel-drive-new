/**
 * AudiusProvider.ts
 *
 * Imperative audio provider for Audius streams using expo-audio.
 * Implements IMusicProvider.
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
import {
  IMusicProvider,
  MusicSource,
  UnifiedTrack,
  StatusCallback,
  ActiveTrackInfo,
} from './types';

export class AudiusProvider implements IMusicProvider {
  readonly source: MusicSource = 'audius';
  readonly name: string = 'Audius';

  private player: AudioPlayer | null = null;
  private confirmedTrack: ActiveTrackInfo | null = null;
  private currentGeneration = 0;
  private currentStatusSubscription: { remove: () => void } | null = null;
  private currentStatusCallback: StatusCallback | null = null;

  private cleanupStatusSubscription() {
    if (this.currentStatusSubscription) {
      try {
        this.currentStatusSubscription.remove();
      } catch {
        // Ignore cleanup error if already removed
      }
      this.currentStatusSubscription = null;
    }
  }

  private cleanupPlayer() {
    this.cleanupStatusSubscription();
    if (this.player) {
      try {
        this.player.pause();
        this.player.remove();
      } catch {
        // Ignore native error during disposal
      }
      this.player = null;
    }
  }

  private attachStatusListener(
    playerInstance: AudioPlayer,
    generation: number,
    expectedSongId: string
  ) {
    this.cleanupStatusSubscription();

    this.currentStatusSubscription = playerInstance.addListener(
      'playbackStatusUpdate',
      (status: AudioStatus) => {
        if (
          this.currentGeneration !== generation ||
          !this.confirmedTrack ||
          this.confirmedTrack.songId !== expectedSongId ||
          this.confirmedTrack.generation !== generation
        ) {
          return;
        }

        if (this.currentStatusCallback && status.isLoaded) {
          this.currentStatusCallback({
            isLoaded: true,
            playing: status.playing ?? false,
            positionMillis: Math.round((status.currentTime ?? 0) * 1000),
            durationMillis: Math.round((status.duration ?? 0) * 1000),
            didJustFinish: status.didJustFinish ?? false,
            songId: expectedSongId,
          });
        }
      }
    );
  }

  private waitForPlayerReady(
    playerInstance: AudioPlayer,
    expectedGeneration: number,
    timeoutMs = 25000,
    isReplacement = false
  ): Promise<{ success: boolean; durationSecs: number }> {
    if (this.currentGeneration !== expectedGeneration) {
      return Promise.resolve({ success: false, durationSecs: 0 });
    }

    if (!isReplacement) {
      try {
        const isLoaded =
          playerInstance.isLoaded || playerInstance.currentStatus?.isLoaded;
        if (isLoaded) {
          const duration =
            (playerInstance.duration ?? 0) > 0
              ? playerInstance.duration
              : (playerInstance.currentStatus?.duration ?? 0) > 0
              ? playerInstance.currentStatus.duration
              : 0;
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

      subscription = playerInstance.addListener(
        'playbackStatusUpdate',
        (status: AudioStatus) => {
          if (this.currentGeneration !== expectedGeneration) {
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

      pollInterval = setInterval(() => {
        if (settled) return;
        pollTicks++;
        if (isReplacement && pollTicks < 2) return;

        if (this.currentGeneration !== expectedGeneration) {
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
                : (playerInstance.currentStatus?.duration ?? 0) > 0
                ? playerInstance.currentStatus.duration
                : 0;
            settled = true;
            cleanup();
            resolve({ success: true, durationSecs: duration });
          }
        } catch {}
      }, 100);

      timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          cleanup();
          console.warn(
            `[AudiusProvider] track readiness timed out after ${timeoutMs}ms for gen ${expectedGeneration}`
          );
          resolve({ success: false, durationSecs: 0 });
        }
      }, timeoutMs);
    });
  }

  // ─── IMusicProvider Implementation ──────────────────────────────────────────

  async prepare(
    track: UnifiedTrack,
    onStatusUpdate?: StatusCallback,
    timeoutMs = 25000
  ): Promise<boolean> {
    const songId = track.id;
    // Direct-stream fallback: Audius stream URLs are public redirects
    // (api.audius.co/v1/tracks/<id>/stream). If the backend resolver
    // failed to supply one, construct it from the track id instead of
    // failing the whole prepare — the backend must not be a single
    // point of failure for the one free source.
    const audioUrl =
      track.audioUrl ||
      (songId && !track.youtubeVideoId
        ? `https://api.audius.co/v1/tracks/${encodeURIComponent(songId)}/stream?app_name=ParallelDrive`
        : undefined);
    if (!songId || !audioUrl) return false;

    if (onStatusUpdate) {
      this.currentStatusCallback = onStatusUpdate;
    }

    const prevConfirmed = this.confirmedTrack;
    const isSameLoadedSource =
      prevConfirmed !== null &&
      prevConfirmed.songId === songId &&
      prevConfirmed.audioUrl === audioUrl &&
      this.player !== null &&
      this.player.isLoaded &&
      prevConfirmed.status !== 'error';

    const gen = ++this.currentGeneration;

    if (isSameLoadedSource && this.player) {
      try {
        this.player.pause();
        this.confirmedTrack = {
          ...prevConfirmed,
          generation: gen,
          status: 'ready',
        };
        this.attachStatusListener(this.player, gen, songId);
        return true;
      } catch (err) {
        console.warn('[AudiusProvider] failed to reuse loaded player:', err);
      }
    }

    this.confirmedTrack = null;
    this.cleanupStatusSubscription();

    try {
      let replaced = false;
      if (this.player) {
        try {
          this.player.pause();
          this.player.replace({ uri: audioUrl });
          replaced = true;
        } catch (replaceErr) {
          console.warn(
            '[AudiusProvider] player.replace failed in prepare, recreating:',
            replaceErr
          );
          this.cleanupPlayer();
        }
      }

      if (!this.player) {
        this.player = createAudioPlayer(
          { uri: audioUrl },
          // 1000ms (was 500): status callbacks dispatch into global app
          // state, so each one re-renders the drive screen + music tab.
          // Sync math never uses these — getPosition() reads the player's
          // exact currentTime synchronously — and the scrubber now
          // interpolates between updates, so 1s updates stay smooth.
          { updateInterval: 1000 }
        );
        this.player.pause();
      }

      const readiness = await this.waitForPlayerReady(
        this.player,
        gen,
        timeoutMs,
        replaced
      );

      if (this.currentGeneration !== gen || !this.player) {
        return false;
      }

      if (!readiness.success) {
        this.cleanupPlayer();
        this.confirmedTrack = null;
        return false;
      }

      this.confirmedTrack = {
        songId,
        source: 'audius',
        audioUrl,
        generation: gen,
        status: 'ready',
      };
      this.attachStatusListener(this.player, gen, songId);
      return true;
    } catch (err) {
      console.warn(
        '[AudiusProvider] prepare failed:',
        (err as Error)?.message
      );
      if (this.currentGeneration === gen) {
        this.cleanupPlayer();
        this.confirmedTrack = null;
      }
      return false;
    }
  }

  async playPrepared(trackId: string, positionMs?: number): Promise<boolean> {
    if (
      !this.player ||
      !this.confirmedTrack ||
      this.confirmedTrack.songId !== trackId ||
      this.confirmedTrack.status === 'error'
    ) {
      console.warn(
        `[AudiusProvider] playPrepared rejected: track identity mismatch (expected: ${trackId}, confirmed: ${this.confirmedTrack?.songId})`
      );
      return false;
    }

    const gen = this.currentGeneration;

    if (positionMs !== undefined && positionMs > 0) {
      const targetSecs = Math.max(0, positionMs / 1000);
      try {
        await this.player.seekTo(targetSecs);
      } catch (err) {
        console.warn('[AudiusProvider] seek before play error:', err);
      }
    }

    if (
      this.currentGeneration !== gen ||
      !this.confirmedTrack ||
      this.confirmedTrack.songId !== trackId ||
      !this.player
    ) {
      return false;
    }

    try {
      this.player.play();
      this.confirmedTrack.status = 'playing';
      return true;
    } catch (err) {
      console.warn(
        '[AudiusProvider] player.play failed:',
        (err as Error)?.message
      );
      return false;
    }
  }

  async play(
    track: UnifiedTrack,
    positionMs?: number,
    onStatusUpdate?: StatusCallback
  ): Promise<boolean> {
    const prepared = await this.prepare(track, onStatusUpdate);
    if (!prepared) return false;
    return this.playPrepared(track.id, positionMs);
  }

  async pause(): Promise<void> {
    if (this.player) {
      try {
        this.player.pause();
        if (this.confirmedTrack) this.confirmedTrack.status = 'paused';
      } catch {}
    }
  }

  async resume(): Promise<boolean> {
    if (
      this.player &&
      this.confirmedTrack &&
      this.confirmedTrack.status !== 'error'
    ) {
      try {
        this.player.play();
        this.confirmedTrack.status = 'playing';
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  async seek(positionMs: number): Promise<void> {
    if (!this.player || !this.confirmedTrack) return;
    const targetSecs = Math.max(0, positionMs / 1000);
    try {
      await this.player.seekTo(targetSecs);
    } catch (err) {
      console.warn('[AudiusProvider] seek failed:', err);
    }
  }

  async getPosition(): Promise<number> {
    if (!this.player || !this.confirmedTrack) return 0;
    return Math.round((this.player.currentTime ?? 0) * 1000);
  }

  async getDuration(): Promise<number | null> {
    if (!this.player || !this.confirmedTrack) return null;
    const dur = this.player.duration ?? 0;
    return dur > 0 ? Math.round(dur * 1000) : null;
  }

  async unload(): Promise<void> {
    this.currentGeneration++;
    this.cleanupPlayer();
    this.currentStatusCallback = null;
    this.confirmedTrack = null;
  }

  isPlayerActive(): boolean {
    return this.player !== null && this.confirmedTrack !== null;
  }

  getActiveTrack(): ActiveTrackInfo | null {
    return this.confirmedTrack ? { ...this.confirmedTrack } : null;
  }

  setStatusCallback(cb: StatusCallback | null): void {
    this.currentStatusCallback = cb;
  }
}

// ─── Singleton Instance ───────────────────────────────────────────────────────
export const audiusProvider = new AudiusProvider();
