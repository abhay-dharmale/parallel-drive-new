/**
 * YouTubeProvider.ts
 *
 * Imperative audio provider for YouTube Music via react-native-youtube-iframe.
 * Implements IMusicProvider.
 *
 * Connects the imperative UnifiedMusicService to the declarative
 * React Native YouTube embedded iframe player component.
 */

import {
  IMusicProvider,
  MusicSource,
  UnifiedTrack,
  StatusCallback,
  ActiveTrackInfo,
} from './types';

export interface YouTubePlayerBridge {
  play: () => Promise<void>;
  pause: () => Promise<void>;
  seekTo: (seconds: number) => Promise<void>;
  getCurrentTime: () => Promise<number>;
  getDuration: () => Promise<number>;
  cueVideo: (videoId: string) => Promise<void>;
  isReady: () => boolean;
}

export class YouTubeProvider implements IMusicProvider {
  readonly source: MusicSource = 'youtube';
  readonly name: string = 'YouTube Music';

  private bridge: YouTubePlayerBridge | null = null;
  private confirmedTrack: ActiveTrackInfo | null = null;
  private currentGeneration = 0;
  private currentStatusCallback: StatusCallback | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private lastPositionMs = 0;
  private isPlayingState = false;

  registerBridge(bridge: YouTubePlayerBridge | null): void {
    this.bridge = bridge;
  }

  private stopPolling() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private startPolling(expectedSongId: string, generation: number) {
    this.stopPolling();
    this.pollTimer = setInterval(async () => {
      if (
        this.currentGeneration !== generation ||
        !this.confirmedTrack ||
        this.confirmedTrack.songId !== expectedSongId ||
        !this.bridge
      ) {
        this.stopPolling();
        return;
      }

      try {
        const [currSec, durSec] = await Promise.all([
          this.bridge.getCurrentTime(),
          this.bridge.getDuration(),
        ]);

        this.lastPositionMs = Math.round(currSec * 1000);
        const durationMs = Math.round(durSec * 1000);

        if (this.currentStatusCallback) {
          this.currentStatusCallback({
            isLoaded: true,
            playing: this.isPlayingState,
            positionMillis: this.lastPositionMs,
            durationMillis: durationMs,
            didJustFinish: false,
          });
        }
      } catch {
        // Bridge query ignored
      }
    }, 1000);
  }

  // ─── IMusicProvider Implementation ──────────────────────────────────────────

  async prepare(
    track: UnifiedTrack,
    onStatusUpdate?: StatusCallback,
    _timeoutMs = 25000
  ): Promise<boolean> {
    const videoId = track.youtubeVideoId || track.id;
    if (!videoId) return false;

    if (onStatusUpdate) {
      this.currentStatusCallback = onStatusUpdate;
    }

    const gen = ++this.currentGeneration;

    if (this.bridge) {
      try {
        await this.bridge.cueVideo(videoId);
      } catch (err) {
        console.warn('[YouTubeProvider] bridge.cueVideo error:', err);
      }
    }

    this.confirmedTrack = {
      songId: track.id,
      source: 'youtube',
      youtubeVideoId: videoId,
      generation: gen,
      status: 'ready',
    };

    return true;
  }

  async playPrepared(trackId: string, positionMs = 0): Promise<boolean> {
    if (
      !this.confirmedTrack ||
      this.confirmedTrack.songId !== trackId ||
      this.confirmedTrack.status === 'error'
    ) {
      return false;
    }

    const gen = this.currentGeneration;

    if (this.bridge) {
      try {
        if (positionMs > 0) {
          await this.bridge.seekTo(positionMs / 1000);
        }
        await this.bridge.play();
        this.confirmedTrack.status = 'playing';
        this.isPlayingState = true;
        this.lastPositionMs = positionMs;
        this.startPolling(trackId, gen);
        return true;
      } catch (err) {
        console.warn('[YouTubeProvider] playPrepared error:', err);
        return false;
      }
    }

    // Bridge not yet mounted, mark as playing so it autoplays on mount
    this.confirmedTrack.status = 'playing';
    this.isPlayingState = true;
    return true;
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
    this.stopPolling();
    if (this.bridge) {
      try {
        await this.bridge.pause();
      } catch {}
    }
    if (this.confirmedTrack) this.confirmedTrack.status = 'paused';
    this.isPlayingState = false;
  }

  async resume(): Promise<boolean> {
    if (this.bridge && this.confirmedTrack) {
      try {
        await this.bridge.play();
        this.confirmedTrack.status = 'playing';
        this.isPlayingState = true;
        this.startPolling(this.confirmedTrack.songId, this.currentGeneration);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  async seek(positionMs: number): Promise<void> {
    if (this.bridge) {
      try {
        await this.bridge.seekTo(positionMs / 1000);
        this.lastPositionMs = positionMs;
      } catch (err) {
        console.warn('[YouTubeProvider] seek error:', err);
      }
    }
  }

  async getPosition(): Promise<number> {
    if (this.bridge) {
      try {
        const sec = await this.bridge.getCurrentTime();
        return Math.round(sec * 1000);
      } catch {
        return this.lastPositionMs;
      }
    }
    return this.lastPositionMs;
  }

  async getDuration(): Promise<number | null> {
    if (this.bridge) {
      try {
        const sec = await this.bridge.getDuration();
        return sec > 0 ? Math.round(sec * 1000) : null;
      } catch {
        return null;
      }
    }
    return null;
  }

  async unload(): Promise<void> {
    this.stopPolling();
    await this.pause().catch(() => {});
    this.confirmedTrack = null;
    this.currentGeneration++;
    this.currentStatusCallback = null;
  }

  isPlayerActive(): boolean {
    return this.confirmedTrack !== null;
  }

  getActiveTrack(): ActiveTrackInfo | null {
    return this.confirmedTrack ? { ...this.confirmedTrack } : null;
  }

  setStatusCallback(cb: StatusCallback | null): void {
    this.currentStatusCallback = cb;
  }
}

export const youtubeProvider = new YouTubeProvider();
