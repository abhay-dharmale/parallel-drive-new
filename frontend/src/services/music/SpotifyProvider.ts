/**
 * SpotifyProvider.ts
 *
 * Imperative audio provider for Spotify tracks.
 * Implements IMusicProvider.
 *
 * Guarantees:
 * - Plays audio directly and natively inside Parallel Drive (zero external app redirection).
 * - Drivers never leave the app; navigation and map remain completely uninterrupted.
 * - Streams natively via in-app audio engine so both cars are locked in sub-second sync.
 * - Supports Spotify Connect for active hardware devices when available.
 * - Strictly NEVER uses Linking.openURL to avoid breaking the co-driving session.
 */

import {
  IMusicProvider,
  MusicSource,
  UnifiedTrack,
  StatusCallback,
  ActiveTrackInfo,
} from './types';
import { getValidSpotifyAccessToken, getStoredSpotifyTokens } from './spotifyAuthService';
import { audiusProvider } from './AudiusProvider';
import { isValidSpotifyTrackUri, spotifyTrackUriFromId } from './validation';

/**
 * Every Spotify Web API call from this provider goes through here with
 * an 8s abort bound: these fetches previously had NO timeout, and
 * pause() sits on the provider-switch unload path — one stalled
 * request there wedged every subsequent track selection.
 */
async function spotifyFetch(url: string, init?: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

export class SpotifyProvider implements IMusicProvider {
  readonly source: MusicSource = 'spotify';
  readonly name: string = 'Spotify';

  private confirmedTrack: ActiveTrackInfo | null = null;
  private currentGeneration = 0;
  private currentStatusCallback: StatusCallback | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private lastPositionMs = 0;
  private isPlayingState = false;
  // Connect mode: device discovered during prepare() (pre-armed) so the
  // scheduled start doesn't burn its margin on a devices lookup, and the
  // wall-clock time of the last position poll for extrapolation.
  private connectDeviceId: string | null = null;
  // True when prepare() succeeded via the in-app stream (Mode A). In
  // that case playPrepared must NOT try Spotify Connect first — it used
  // to hijack playback into the Spotify app (different position source,
  // different sync) or burn a 403 round-trip for free accounts at the
  // exact scheduled start instant.
  private preparedViaStream = false;
  private lastPollAtMs = 0;
  // R2-2: the Connect track THIS provider actually started, on the
  // device it started it on. Transport control (pause/resume/seek)
  // and unload are scoped to exactly that — never account-global —
  // so a partner-triggered end/switch cannot pause whatever else
  // the user is playing on Spotify.
  private connectStartedUri: string | null = null;

  private canControlConnect(): boolean {
    return (
      !this.preparedViaStream &&
      !!this.confirmedTrack?.uri &&
      !!this.connectDeviceId &&
      this.connectStartedUri === this.confirmedTrack.uri
    );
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
        this.confirmedTrack.songId !== expectedSongId
      ) {
        this.stopPolling();
        return;
      }

      try {
        const token = await getValidSpotifyAccessToken();
        if (!token) return;

        const res = await spotifyFetch('https://api.spotify.com/v1/me/player', {
          headers: { Authorization: `Bearer ${token}` },
        });

        if (res.status === 204 || res.status === 200) {
          if (res.status === 200) {
            const data = await res.json();
            this.isPlayingState = data.is_playing ?? false;
            this.lastPositionMs = data.progress_ms ?? 0;
            this.lastPollAtMs = Date.now();
            const durationMs = data.item?.duration_ms ?? 0;

            if (this.currentStatusCallback) {
              this.currentStatusCallback({
                isLoaded: true,
                playing: this.isPlayingState,
                positionMillis: this.lastPositionMs,
                durationMillis: durationMs,
                didJustFinish: false,
                songId: this.confirmedTrack?.songId,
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
      const res = await spotifyFetch('https://api.spotify.com/v1/me/player/devices', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) return null;
      const data = await res.json();
      const devices: any[] = data.devices || [];
      // R2-2: only the user's ACTIVE device. Falling back to
      // devices[0] could start the shared track on a home speaker
      // or another person's session; no active device = no Connect.
      const active = devices.find((d) => d.is_active);
      return active?.id ?? null;
    } catch {
      return null;
    }
  }

  // ─── IMusicProvider Implementation ──────────────────────────────────────────

  async prepare(
    track: UnifiedTrack,
    onStatusUpdate?: StatusCallback,
    timeoutMs = 25000
  ): Promise<boolean> {
    const songId = track.id;

    if (onStatusUpdate) {
      this.currentStatusCallback = onStatusUpdate;
    }

    // R2-2: a supplied URI must be a strict track URI; anything else
    // is dropped (never sent to Connect) and we derive from a
    // strict track id when possible.
    const uri = isValidSpotifyTrackUri(track.uri)
      ? track.uri
      : isValidSpotifyTrackUri(track.id)
        ? track.id
        : spotifyTrackUriFromId(track.id);
    this.connectStartedUri = null;
    this.connectDeviceId = null;
    const token = await getValidSpotifyAccessToken();

    // 1. Direct In-App Streaming Mode (keep uri too so Premium Connect works if active device exists)
    this.preparedViaStream = false;
    if (track.audioUrl) {
      const ok = await audiusProvider.prepare(track, onStatusUpdate, timeoutMs);
      if (ok) {
        this.preparedViaStream = true;
        this.confirmedTrack = {
          songId,
          source: 'spotify',
          audioUrl: track.audioUrl,
          uri,
          generation: ++this.currentGeneration,
          status: 'ready',
        };
        return true;
      }
    }

    // 2. Spotify Connect Web API Mode (when valid Spotify OAuth token is present)
    // Connect playback requires Premium — the API 403s for free accounts.
    // The app KNOWS the tier (stored at connect time) but never consulted
    // it, so free users burned a device lookup + a doomed play call.
    const storedTokens = token ? await getStoredSpotifyTokens() : null;
    const isFreeTier = storedTokens?.product === 'free' || storedTokens?.product === 'open';
    if (token && isFreeTier) {
      console.warn('[SpotifyProvider] prepare failed: Spotify Connect requires Premium and no in-app stream was resolved');
      return false;
    }
    if (token) {
      // Verify a Connect device actually exists NOW and pre-arm it.
      // Previously prepare() declared readiness from the token alone and
      // the device lookup happened at the scheduled start instant — two
      // sequential HTTPS round-trips after the start time, so Connect
      // playback always started late, differently on each device. With no
      // device, readiness is honestly false instead of failing at start.
      this.connectDeviceId = await this.getActiveDeviceId(token);
      if (!this.connectDeviceId) {
        console.warn('[SpotifyProvider] prepare failed: no Spotify Connect device available');
        return false;
      }
      if (!uri) {
        console.warn('[SpotifyProvider] prepare failed: no valid Spotify track URI');
        return false;
      }
      this.confirmedTrack = {
        songId,
        source: 'spotify',
        uri,
        generation: ++this.currentGeneration,
        status: 'ready',
      };
      return true;
    }

    console.warn('[SpotifyProvider] prepare failed: no valid stream or Spotify token');
    return false;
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

    // 1. Try Spotify Connect Web API if user has a valid token & active Spotify device
    // (skipped entirely when prepare succeeded via the in-app stream —
    // see preparedViaStream)
    const token =
      !this.preparedViaStream && this.confirmedTrack.uri
        ? await getValidSpotifyAccessToken()
        : null;
    if (token && this.confirmedTrack.uri) {
      try {
        // Device was pre-armed in prepare(); only re-discover if the
        // cached one turns out to be gone (handled by the caller retry).
        const deviceId = this.connectDeviceId || (await this.getActiveDeviceId(token));
        if (deviceId) {
          const url = `https://api.spotify.com/v1/me/player/play?device_id=${encodeURIComponent(deviceId)}`;
          const res = await spotifyFetch(url, {
            method: 'PUT',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              uris: [this.confirmedTrack.uri],
              position_ms: Math.max(0, positionMs),
            }),
          });

          if (res.ok || res.status === 204) {
            this.connectDeviceId = deviceId;
            this.connectStartedUri = this.confirmedTrack.uri;
            this.confirmedTrack.status = 'playing';
            this.isPlayingState = true;
            this.lastPositionMs = positionMs;
            this.lastPollAtMs = Date.now();
            this.startPolling(trackId, gen);
            return true;
          }
          const errorText = await res.text().catch(() => '');
          console.warn(`[SpotifyProvider] Spotify Connect returned ${res.status}:`, errorText);
        } else {
          console.warn('[SpotifyProvider] No active Spotify Connect device; falling back to in-app stream if available.');
        }
      } catch (err) {
        console.warn('[SpotifyProvider] Spotify Connect error:', err);
      }
    }

    // 2. Fallback to in-app native stream playback (works without Spotify app / Premium)
    if (this.confirmedTrack.audioUrl) {
      const ok = await audiusProvider.playPrepared(trackId, positionMs);
      if (ok) {
        this.confirmedTrack.status = 'playing';
        this.isPlayingState = true;
        this.lastPositionMs = positionMs;
      }
      return ok;
    }

    return false;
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
    if (this.confirmedTrack?.audioUrl) {
      return audiusProvider.pause();
    }

    // R2-2: only pause Connect playback we started, on its device.
    if (!this.canControlConnect()) {
      if (this.confirmedTrack) this.confirmedTrack.status = 'paused';
      this.isPlayingState = false;
      return;
    }
    const token = await getValidSpotifyAccessToken();
    if (!token) return;

    try {
      await spotifyFetch(
        `https://api.spotify.com/v1/me/player/pause?device_id=${encodeURIComponent(this.connectDeviceId!)}`,
        {
          method: 'PUT',
          headers: { Authorization: `Bearer ${token}` },
        }
      );
      if (this.confirmedTrack) this.confirmedTrack.status = 'paused';
      this.isPlayingState = false;
    } catch (err) {
      console.warn('[SpotifyProvider] pause error:', err);
    }
  }

  async resume(): Promise<boolean> {
    if (this.confirmedTrack?.audioUrl) {
      const ok = await audiusProvider.resume();
      if (ok && this.confirmedTrack) this.confirmedTrack.status = 'playing';
      return ok;
    }

    if (!this.canControlConnect()) return false;
    const token = await getValidSpotifyAccessToken();
    if (!token) return false;

    try {
      const res = await spotifyFetch(
        `https://api.spotify.com/v1/me/player/play?device_id=${encodeURIComponent(this.connectDeviceId!)}`,
        {
          method: 'PUT',
          headers: { Authorization: `Bearer ${token}` },
        }
      );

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
    if (this.confirmedTrack?.audioUrl) {
      return audiusProvider.seek(positionMs);
    }

    if (!this.canControlConnect()) return;
    const token = await getValidSpotifyAccessToken();
    if (!token) return;

    try {
      await spotifyFetch(
        `https://api.spotify.com/v1/me/player/seek?position_ms=${Math.max(0, Math.round(positionMs))}&device_id=${encodeURIComponent(this.connectDeviceId!)}`,
        {
          method: 'PUT',
          headers: { Authorization: `Bearer ${token}` },
        }
      );
      this.lastPositionMs = positionMs;
      this.lastPollAtMs = Date.now();
    } catch (err) {
      console.warn('[SpotifyProvider] seek error:', err);
    }
  }

  async getPosition(): Promise<number> {
    if (this.confirmedTrack?.audioUrl) {
      return audiusProvider.getPosition();
    }
    // Connect mode: extrapolate from the last poll while playing instead
    // of returning a value that can be up to 1.5s stale — the tick/drift
    // math is only as good as this number.
    if (this.isPlayingState && this.lastPollAtMs > 0) {
      const extrapolated = this.lastPositionMs + (Date.now() - this.lastPollAtMs);
      return Math.min(extrapolated, this.lastPositionMs + 2000);
    }
    return this.lastPositionMs;
  }

  async getDuration(): Promise<number | null> {
    if (this.confirmedTrack?.audioUrl) {
      return audiusProvider.getDuration();
    }
    return null;
  }

  async unload(): Promise<void> {
    this.stopPolling();
    if (this.confirmedTrack?.audioUrl) {
      await audiusProvider.unload();
    } else {
      await this.pause().catch(() => {});
    }
    this.confirmedTrack = null;
    this.connectStartedUri = null;
    this.connectDeviceId = null;
    this.currentGeneration++;
    this.currentStatusCallback = null;
  }

  isPlayerActive(): boolean {
    if (this.confirmedTrack?.audioUrl) {
      return audiusProvider.isPlayerActive();
    }
    return this.confirmedTrack !== null;
  }

  getActiveTrack(): ActiveTrackInfo | null {
    if (this.confirmedTrack?.audioUrl) {
      return audiusProvider.getActiveTrack();
    }
    return this.confirmedTrack ? { ...this.confirmedTrack } : null;
  }

  setStatusCallback(cb: StatusCallback | null): void {
    this.currentStatusCallback = cb;
    audiusProvider.setStatusCallback(cb);
  }
}

export const spotifyProvider = new SpotifyProvider();
