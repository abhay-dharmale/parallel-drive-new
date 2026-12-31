/**
 * UnifiedMusicService.ts
 *
 * Central dispatcher orchestrating multiple streaming providers (Audius, Spotify, YouTube).
 * Ensures only one provider is active at any time, preventing conflicting audio output.
 * Preserves the exact same imperative API expected by AppContext and player components.
 */

import { setAudioModeAsync } from 'expo-audio';
import NetInfo from '@react-native-community/netinfo';
import {
  IMusicProvider,
  MusicSource,
  UnifiedTrack,
  StatusCallback,
  ActiveTrackInfo,
} from './types';
import { audiusProvider, AudiusProvider } from './AudiusProvider';
import { spotifyProvider } from './SpotifyProvider';
import type { PlaybackErrorInfo } from './spotifyConnect';
import { youtubeProvider } from './YouTubeProvider';

class UnifiedMusicService {
  private providers: Map<MusicSource, IMusicProvider> = new Map();
  private activeSource: MusicSource = 'audius';
  private currentStatusCallback: StatusCallback | null = null;

  constructor() {
    // Default provider is always Audius
    this.registerProvider(audiusProvider);
    this.registerProvider(spotifyProvider);
    this.registerProvider(youtubeProvider);
  }

  registerProvider(provider: IMusicProvider): void {
    this.providers.set(provider.source, provider);
  }

  getProvider(source: MusicSource): IMusicProvider {
    const provider = this.providers.get(source);
    if (!provider) {
      console.warn(
        `[UnifiedMusicService] provider for '${source}' not registered; falling back to Audius`
      );
      return audiusProvider;
    }
    return provider;
  }

  getActiveProvider(): IMusicProvider {
    return this.getProvider(this.activeSource);
  }

  // ── Global Audio Session ──────────────────────────────────────────────────

  async configureAudioSession(): Promise<void> {
    await setAudioModeAsync({
      playsInSilentMode: true,
      shouldPlayInBackground: true,
      shouldRouteThroughEarpiece: false,
    });
  }

  async getAdaptiveQuality(): Promise<'high' | 'low'> {
    const net = await NetInfo.fetch();
    return net.type === 'cellular' ? 'low' : 'high';
  }

  // Newest prepare/play/unload: switching providers waits for the old
  // one to stop, and an older request must not take over afterwards.
  private requestSeq = 0;
  private stopEpoch = 0;

  /**
   * Changes on every pause and unload. A caller compares it before and
   * after a start: a start that a pause overtook is not a failure.
   */
  getStopEpoch(): number {
    return this.stopEpoch;
  }

  /** Make `target` the active provider; false if a newer request won. */
  private async switchTo(target: MusicSource): Promise<boolean> {
    const request = ++this.requestSeq;
    if (this.activeSource !== target) {
      const previous = this.getProvider(this.activeSource);
      this.activeSource = target;
      await previous.unload();
    }
    return request === this.requestSeq;
  }

  // ── Dispatcher API ────────────────────────────────────────────────────────

  async prepare(
    track: UnifiedTrack,
    onStatusUpdate?: StatusCallback,
    timeoutMs = 25000
  ): Promise<boolean> {
    // An explicit 'audius' source is authoritative: an Audius track must
    // never be rerouted to the YouTube provider by a stray cross-match
    // video id (that detour bypassed the Audius stream entirely). Other
    // sources keep the cross-match routing (spotify → youtube when a
    // video was resolved for it).
    const targetSource =
      track.source === 'audius'
        ? 'audius'
        : track.youtubeVideoId
          ? 'youtube'
          : (track.source || 'audius');

    if (!(await this.switchTo(targetSource))) return false;

    const provider = this.getProvider(targetSource);
    const cb = onStatusUpdate || this.currentStatusCallback || undefined;
    return provider.prepare(track, cb, timeoutMs);
  }

  async playPrepared(
    trackId: string,
    positionMs?: number,
    source?: MusicSource
  ): Promise<boolean> {
    const provider = source ? this.getProvider(source) : this.getActiveProvider();
    return provider.playPrepared(trackId, positionMs);
  }

  async play(
    track: UnifiedTrack,
    positionMs?: number,
    onStatusUpdate?: StatusCallback,
    options?: { immediate?: boolean }
  ): Promise<boolean> {
    const targetSource =
      track.source === 'audius'
        ? 'audius'
        : track.youtubeVideoId
          ? 'youtube'
          : (track.source || 'audius');

    const epoch = this.stopEpoch;
    if (!(await this.switchTo(targetSource)) || epoch !== this.stopEpoch) return false;

    const provider = this.getProvider(targetSource);
    const cb = onStatusUpdate || this.currentStatusCallback || undefined;
    // Solo/local fast path (Audius only): command playback immediately
    // and confirm readiness in the background. The paired flow keeps
    // the gated play — the ready handshake needs confirmed readiness.
    if (options?.immediate && provider instanceof AudiusProvider) {
      return provider.playImmediate(track, positionMs, cb);
    }
    return provider.play(track, positionMs, cb);
  }

  async pause(): Promise<void> {
    this.stopEpoch++;
    await this.getActiveProvider().pause();
  }

  async resume(): Promise<boolean> {
    return this.getActiveProvider().resume();
  }

  async seek(positionMs: number): Promise<void> {
    await this.getActiveProvider().seek(positionMs);
  }

  /** PR #42: rate nudge if the active provider supports it. */
  setRate(rate: number): boolean {
    const provider = this.getActiveProvider();
    return provider.setRate ? provider.setRate(rate) : false;
  }

  /** Every provider, so none stays quiet after a switch mid-prompt. */
  setDucked(ducked: boolean): void {
    for (const provider of this.providers.values()) provider.setDucked?.(ducked);
  }

  isRunning(): boolean {
    return this.getActiveProvider().isRunning?.() ?? true;
  }

  async getPosition(): Promise<number> {
    return this.getActiveProvider().getPosition();
  }

  async getDuration(): Promise<number | null> {
    return this.getActiveProvider().getDuration();
  }

  async unload(): Promise<void> {
    this.stopEpoch++;
    this.requestSeq++;
    // Unload all registered providers to guarantee silence. Together, so
    // a slow one cannot reach a song picked after this call.
    await Promise.all([...this.providers.values()].map((provider) => provider.unload()));
  }

  isPlayerActive(): boolean {
    return this.getActiveProvider().isPlayerActive();
  }

  getActiveTrack(): ActiveTrackInfo | null {
    return this.getActiveProvider().getActiveTrack();
  }

  setStatusCallback(cb: StatusCallback | null): void {
    this.currentStatusCallback = cb;
    for (const provider of this.providers.values()) {
      provider.setStatusCallback(cb);
    }
  }

  /** Typed reason the active provider's last start failed (PR #35). */
  getLastPlaybackError(): PlaybackErrorInfo | null {
    return this.getActiveProvider().getLastError?.() ?? null;
  }

  /**
   * Pre-warm Spotify Connect (token + device list) while the user
   * browses, so a tap doesn't pay discovery latency. No-op when
   * Spotify isn't connected.
   */
  async warmSpotifyConnect(): Promise<void> {
    await spotifyProvider.warmConnect();
  }
}

export const unifiedMusicService = new UnifiedMusicService();
