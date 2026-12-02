/**
 * YouTubeProvider.ts
 *
 * Imperative audio/video provider for YouTube Music via react-native-youtube-iframe.
 * Implements IMusicProvider.
 *
 * Connects the imperative UnifiedMusicService to the declarative
 * React Native YouTube embedded iframe player component with genuine readiness,
 * state reporting, and resource management.
 */

import {
  IMusicProvider,
  MusicSource,
  UnifiedTrack,
  StatusCallback,
  ActiveTrackInfo,
} from './types';

export type YouTubePlayerState =
  | 'unstarted'
  | 'ended'
  | 'playing'
  | 'paused'
  | 'buffering'
  | 'cued'
  | 'error';

export interface YouTubePlayerBridge {
  play: () => Promise<void>;
  pause: () => Promise<void>;
  seekTo: (seconds: number) => Promise<void>;
  getCurrentTime: () => Promise<number>;
  getDuration: () => Promise<number>;
  cueVideo: (videoId: string, generation?: number) => Promise<boolean>;
  isReady: () => boolean;
  getVideoId: () => string;
}

export class YouTubeProvider implements IMusicProvider {
  readonly source: MusicSource = 'youtube';
  readonly name: string = 'YouTube Music';

  private bridge: YouTubePlayerBridge | null = null;
  private confirmedTrack: ActiveTrackInfo | null = null;
  private currentGeneration = 0;
  private currentStatusCallback: StatusCallback | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private isPollingQuerying = false;
  private lastPositionMs = 0;
  private isPlayingState = false;
  private lastKnownPlayerState: YouTubePlayerState = 'unstarted';
  private currentTrackDurationSec?: number;

  registerBridge(bridge: YouTubePlayerBridge | null): void {
    this.bridge = bridge;
  }

  onPlayerStateChange(state: YouTubePlayerState): void {
    this.lastKnownPlayerState = state;
    if (state === 'playing') {
      this.isPlayingState = true;
      if (this.confirmedTrack) this.confirmedTrack.status = 'playing';
      if (this.currentStatusCallback) {
        this.currentStatusCallback({
          isLoaded: true,
          playing: true,
          positionMillis: this.lastPositionMs,
          durationMillis: this.currentTrackDurationSec ? this.currentTrackDurationSec * 1000 : 0,
          didJustFinish: false,
        });
      }
    } else if (state === 'paused') {
      this.isPlayingState = false;
      if (this.confirmedTrack) this.confirmedTrack.status = 'paused';
      if (this.currentStatusCallback) {
        this.currentStatusCallback({
          isLoaded: true,
          playing: false,
          positionMillis: this.lastPositionMs,
          durationMillis: this.currentTrackDurationSec ? this.currentTrackDurationSec * 1000 : 0,
          didJustFinish: false,
        });
      }
    } else if (state === 'ended') {
      this.isPlayingState = false;
      if (this.confirmedTrack) this.confirmedTrack.status = 'paused';
      if (this.currentStatusCallback) {
        this.currentStatusCallback({
          isLoaded: true,
          playing: false,
          positionMillis: this.lastPositionMs,
          durationMillis: this.lastPositionMs,
          didJustFinish: true,
        });
      }
    }
  }

  onPlayerError(error: string): void {
    console.warn('[YouTubeProvider] Player error reported:', error);
    if (this.confirmedTrack) {
      this.confirmedTrack.status = 'error';
    }
    this.isPlayingState = false;
    this.stopPolling();
    if (this.currentStatusCallback) {
      this.currentStatusCallback({
        isLoaded: false,
        playing: false,
        positionMillis: this.lastPositionMs,
        durationMillis: 0,
        didJustFinish: false,
      });
    }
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

      if (this.isPollingQuerying) return;
      this.isPollingQuerying = true;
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
            durationMillis: durationMs > 0 ? durationMs : 0,
            didJustFinish: false,
          });
        }
      } catch {
        // Bridge query ignored
      } finally {
        this.isPollingQuerying = false;
      }
    }, 1000);
  }

  // ─── IMusicProvider Implementation ──────────────────────────────────────────

  async prepare(
    track: UnifiedTrack,
    onStatusUpdate?: StatusCallback,
    timeoutMs = 5000
  ): Promise<boolean> {
    const videoId = track.youtubeVideoId || track.id;
    if (!videoId) return false;

    if (onStatusUpdate) {
      this.currentStatusCallback = onStatusUpdate;
    }

    const gen = ++this.currentGeneration;
    this.currentTrackDurationSec = track.duration;
    this.confirmedTrack = {
      songId: track.id,
      source: 'youtube',
      youtubeVideoId: videoId,
      generation: gen,
      status: 'loading',
    };

    // The player host mounts when this track becomes current, so the
    // bridge may register a moment after prepare() is called. Wait briefly
    // for it instead of declaring readiness with no player at all.
    let waitedMs = 0;
    while (!this.bridge && waitedMs < 3000) {
      await new Promise((r) => setTimeout(r, 150));
      waitedMs += 150;
      if (gen !== this.currentGeneration) return false;
    }
    if (!this.bridge) {
      if (this.confirmedTrack?.generation === gen) {
        this.confirmedTrack.status = 'error';
      }
      return false;
    }

    // Genuine readiness: resolve only when the video is actually cued.
    const cued = await this.bridge.cueVideo(videoId, gen).catch(() => false);
    if (gen !== this.currentGeneration) return false;
    if (!cued) {
      if (this.confirmedTrack?.generation === gen) {
        this.confirmedTrack.status = 'error';
      }
      return false;
    }

    if (this.confirmedTrack?.generation === gen) {
      this.confirmedTrack.status = 'ready';
    }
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
    this.confirmedTrack.status = 'playing';
    this.isPlayingState = true;
    this.lastPositionMs = positionMs;

    if (this.bridge) {
      try {
        if (positionMs > 0) {
          await this.bridge.seekTo(positionMs / 1000);
        }
        await this.bridge.play();
      } catch (err) {
        console.warn('[YouTubeProvider] playPrepared error:', err);
      }
    }

    this.startPolling(trackId, gen);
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
        const durSec = await this.bridge.getDuration();
        // If ad is playing (player reported duration is significantly shorter than full track duration),
        // skip seeking into an active ad to avoid interrupting ad playback or throwing iframe errors
        if (
          durSec > 0 &&
          durSec < 60 &&
          this.currentTrackDurationSec &&
          this.currentTrackDurationSec > 120
        ) {
          console.warn(
            '[YouTubeProvider] Ad playback detected (player duration:',
            durSec,
            's vs track duration:',
            this.currentTrackDurationSec,
            's). Skipping seek.'
          );
          return;
        }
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
    this.currentTrackDurationSec = undefined;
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
