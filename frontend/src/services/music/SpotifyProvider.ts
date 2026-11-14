/**
 * SpotifyProvider.ts
 *
 * Imperative audio provider for Spotify Web API.
 * Implements IMusicProvider.
 *
 * Controls playback on active Spotify Connect devices using Spotify Web API.
 * Requires user's Spotify account to have Spotify Premium.
 */

import {
  IMusicProvider,
  MusicSource,
  UnifiedTrack,
  StatusCallback,
  ActiveTrackInfo,
} from './types';
import {
  getValidSpotifyAccessToken,
  getStoredSpotifyTokens,
} from './spotifyAuthService';

export class SpotifyProvider implements IMusicProvider {
  readonly source: MusicSource = 'spotify';
  readonly name: string = 'Spotify';

  private confirmedTrack: ActiveTrackInfo | null = null;
  private currentGeneration = 0;
  private currentStatusCallback: StatusCallback | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private lastPositionMs = 0;
  private isPlayingState = false;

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
        this.confirmedTrack.songId !== expectedSongId
      ) {
        this.stopPolling();
        return;
      }

      try {
        const token = await getValidSpotifyAccessToken();
        if (!token) return;

        const res = await fetch('https://api.spotify.com/v1/me/player', {
          headers: { Authorization: `Bearer ${token}` },
        });

        if (res.status === 204 || res.status === 200) {
          if (res.status === 200) {
            const data = await res.json();
            this.isPlayingState = data.is_playing ?? false;
            this.lastPositionMs = data.progress_ms ?? 0;
            const durationMs = data.item?.duration_ms ?? 0;

            if (this.currentStatusCallback) {
              this.currentStatusCallback({
                isLoaded: true,
                playing: this.isPlayingState,
                positionMillis: this.lastPositionMs,
                durationMillis: durationMs,
                didJustFinish: false,
              });
            }
          }
        }
      } catch {
        // Polling failure, silent
      }
    }, 1500);
  }

  private async getActiveDeviceId(token: string): Promise<string | null> {
    try {
      const res = await fetch('https://api.spotify.com/v1/me/player/devices', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) return null;
      const data = await res.json();
      const devices: any[] = data.devices || [];
      const active = devices.find((d) => d.is_active);
      if (active) return active.id;
      if (devices.length > 0) return devices[0].id;
      return null;
    } catch {
      return null;
    }
  }

  // ─── IMusicProvider Implementation ──────────────────────────────────────────

  async prepare(
    track: UnifiedTrack,
    onStatusUpdate?: StatusCallback,
    _timeoutMs = 25000
  ): Promise<boolean> {
    const songId = track.id;
    const uri = track.uri || (track.id.startsWith('spotify:track:') ? track.id : `spotify:track:${track.id}`);

    if (onStatusUpdate) {
      this.currentStatusCallback = onStatusUpdate;
    }

    const token = await getValidSpotifyAccessToken();
    if (!token) {
      console.warn('[SpotifyProvider] prepare failed: no valid Spotify token');
      return false;
    }

    const gen = ++this.currentGeneration;

    this.confirmedTrack = {
      songId,
      source: 'spotify',
      uri,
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

    const token = await getValidSpotifyAccessToken();
    if (!token) return false;

    const uri = this.confirmedTrack.uri;
    if (!uri) return false;

    const gen = this.currentGeneration;

    try {
      const deviceId = await this.getActiveDeviceId(token);
      const url = deviceId
        ? `https://api.spotify.com/v1/me/player/play?device_id=${deviceId}`
        : 'https://api.spotify.com/v1/me/player/play';

      const res = await fetch(url, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          uris: [uri],
          position_ms: Math.max(0, positionMs),
        }),
      });

      if (!res.ok && res.status !== 204) {
        const errorText = await res.text();
        console.warn(`[SpotifyProvider] play failed status ${res.status}:`, errorText);
        return false;
      }

      this.confirmedTrack.status = 'playing';
      this.isPlayingState = true;
      this.lastPositionMs = positionMs;
      this.startPolling(trackId, gen);

      return true;
    } catch (err) {
      console.warn('[SpotifyProvider] play error:', err);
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
    this.stopPolling();
    const token = await getValidSpotifyAccessToken();
    if (!token) return;

    try {
      await fetch('https://api.spotify.com/v1/me/player/pause', {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (this.confirmedTrack) this.confirmedTrack.status = 'paused';
      this.isPlayingState = false;
    } catch (err) {
      console.warn('[SpotifyProvider] pause error:', err);
    }
  }

  async resume(): Promise<boolean> {
    const token = await getValidSpotifyAccessToken();
    if (!token) return false;

    try {
      const res = await fetch('https://api.spotify.com/v1/me/player/play', {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}` },
      });

      if (res.ok || res.status === 204) {
        if (this.confirmedTrack) {
          this.confirmedTrack.status = 'playing';
          this.startPolling(this.confirmedTrack.songId, this.currentGeneration);
        }
        this.isPlayingState = true;
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  async seek(positionMs: number): Promise<void> {
    const token = await getValidSpotifyAccessToken();
    if (!token) return;

    try {
      await fetch(
        `https://api.spotify.com/v1/me/player/seek?position_ms=${Math.max(0, Math.round(positionMs))}`,
        {
          method: 'PUT',
          headers: { Authorization: `Bearer ${token}` },
        }
      );
      this.lastPositionMs = positionMs;
    } catch (err) {
      console.warn('[SpotifyProvider] seek error:', err);
    }
  }

  async getPosition(): Promise<number> {
    return this.lastPositionMs;
  }

  async getDuration(): Promise<number | null> {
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

export const spotifyProvider = new SpotifyProvider();
