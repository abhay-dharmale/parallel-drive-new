/**
 * SpotifyProvider.ts
 *
 * Imperative audio provider for Spotify tracks.
 * Implements IMusicProvider.
 *
 * Playback modes, in the order the selector chooses them (PR #35):
 * - Spotify Connect (exact recording, plays inside Spotify's app,
 *   background-safe): requires Premium and a Connect device. An
 *   already-active device is used as-is; with none active, the
 *   user's own inactive phone/tablet is woken via the Connect
 *   transfer endpoint during prepare() so the scheduled start is a
 *   single play PUT. Inactive speakers/TVs/computers are never
 *   transfer targets (audit R2-2: the shared track must not start
 *   on a home speaker or someone else's session).
 * - In-app stream (cross-matched Audius audioUrl): the fallback when
 *   Connect is unavailable (free tier, no device, no token).
 *
 * Every failure sets a typed PlaybackErrorInfo (getLastError) so the
 * UI can distinguish "open Spotify" from "Premium needed" from
 * "session expired" from "no connection" instead of one generic
 * toast. All Web API calls are timeout-bounded; a 401 force-refreshes
 * the token and retries once (a revoked-but-unexpired token used to
 * fail every call identically); a device that vanished between
 * prepare and play is rediscovered + transferred + retried once.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  IMusicProvider,
  MusicSource,
  UnifiedTrack,
  StatusCallback,
  ActiveTrackInfo,
  PlaybackErrorInfo,
} from './types';
import { getValidSpotifyAccessToken, getStoredSpotifyTokens } from './spotifyAuthService';
import { audiusProvider } from './AudiusProvider';
import { isValidSpotifyTrackUri, spotifyTrackUriFromId } from './validation';
import {
  SpotifyDevice,
  connectPollOutcome,
  selectConnectDevice,
  isKnownFreeProduct,
  noDeviceError,
  premiumRequiredError,
  classifySpotifyPlaybackError,
  networkPlaybackError,
} from './spotifyConnect';
import { fetchWithTimeoutRetry, parseRetryAfterMs } from './musicNet';

const SPOTIFY_API = 'https://api.spotify.com/v1';
const LAST_DEVICE_KEY = 'pd:spotify:lastConnectDeviceId';
// Device list freshness: warmConnect() fills this when the Spotify
// tab opens, so a tap usually skips the devices round-trip entirely.
const DEVICE_CACHE_TTL_MS = 20_000;
const API_TIMEOUT_MS = 6000;

interface DeviceCache {
  devices: SpotifyDevice[];
  atMs: number;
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
  // Connect mode: device discovered/transferred during prepare()
  // (pre-armed) so the scheduled start doesn't burn its margin on a
  // devices lookup or a transfer, and the wall-clock time of the
  // last position poll for extrapolation.
  private connectDeviceId: string | null = null;
  // True when prepare() succeeded via the in-app stream. In that case
  // playPrepared must NOT try Spotify Connect first — it would hijack
  // playback into the Spotify app (different position source,
  // different sync) at the exact scheduled start instant.
  private preparedViaStream = false;
  private lastPollAtMs = 0;
  // R2-2: the Connect track THIS provider actually started, on the
  // device it started it on. Transport control (pause/resume/seek)
  // and unload are scoped to exactly that — never account-global —
  // so a partner-triggered end/switch cannot pause whatever else
  // the user is playing on Spotify.
  private connectStartedUri: string | null = null;
  // Newest play/pause/unload, and whether it asked for sound. A play
  // request takes seconds; if a pause came meanwhile, Spotify is told
  // to stop again once the request lands.
  private commandSeq = 0;
  private wantsPlay = false;
  private lastError: PlaybackErrorInfo | null = null;
  private deviceCache: DeviceCache | null = null;
  private lastUsedDeviceId: string | null = null;
  private lastUsedLoaded = false;

  getLastError(): PlaybackErrorInfo | null {
    return this.lastError;
  }

  private command(play: boolean): number {
    this.wantsPlay = play;
    return ++this.commandSeq;
  }

  /** A start was overtaken: is this song still meant to be playing? */
  private stillWanted(trackId: string): boolean {
    return this.wantsPlay && this.confirmedTrack?.songId === trackId;
  }

  private async silenceDevice(deviceId: string): Promise<void> {
    await this.apiCall(
      `/me/player/pause?device_id=${encodeURIComponent(deviceId)}`,
      { method: 'PUT' },
      5000
    ).catch(() => {});
  }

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

  /**
   * One authenticated Spotify Web API call: timeout-bounded, GETs
   * retry once on network/5xx, and a 401 force-refreshes the token
   * and retries exactly once. Returns null when there is no usable
   * token at all (not connected / refresh revoked).
   */
  private async apiCall(
    path: string,
    init: RequestInit = {},
    timeoutMs = API_TIMEOUT_MS
  ): Promise<Response | null> {
    let token = await getValidSpotifyAccessToken();
    if (!token) return null;
    const attempt = (t: string) =>
      fetchWithTimeoutRetry(
        `${SPOTIFY_API}${path}`,
        {
          ...init,
          headers: {
            ...(init.headers as Record<string, string> | undefined),
            Authorization: `Bearer ${t}`,
          },
        },
        { timeoutMs, retries: 1 }
      );
    let res = await attempt(token);
    if (res.status === 401) {
      token = await getValidSpotifyAccessToken(true);
      if (!token) return null;
      res = await attempt(token);
    }
    return res;
  }

  private async loadLastUsedDeviceId(): Promise<string | null> {
    if (this.lastUsedLoaded) return this.lastUsedDeviceId;
    this.lastUsedLoaded = true;
    try {
      this.lastUsedDeviceId = await AsyncStorage.getItem(LAST_DEVICE_KEY);
    } catch {
      this.lastUsedDeviceId = null;
    }
    return this.lastUsedDeviceId;
  }

  private rememberDevice(deviceId: string): void {
    this.lastUsedDeviceId = deviceId;
    this.lastUsedLoaded = true;
    AsyncStorage.setItem(LAST_DEVICE_KEY, deviceId).catch(() => {});
  }

  /**
   * Device list, cache-first. Throws PlaybackErrorInfo-shaped
   * failures via lastError + null return for auth/network so callers
   * can surface the real cause instead of "no device".
   */
  private async listDevices(forceFresh = false): Promise<SpotifyDevice[] | null> {
    if (
      !forceFresh &&
      this.deviceCache &&
      Date.now() - this.deviceCache.atMs < DEVICE_CACHE_TTL_MS
    ) {
      return this.deviceCache.devices;
    }
    let res: Response | null;
    try {
      res = await this.apiCall('/me/player/devices');
    } catch (err) {
      this.lastError = networkPlaybackError(
        (err as Error)?.name === 'MusicServiceError' &&
          (err as any)?.code === 'timeout'
      );
      return null;
    }
    if (!res) {
      this.lastError = {
        kind: 'not_connected',
        title: 'Spotify Not Connected',
        message: 'Connect your Spotify account to play Spotify tracks.',
        action: 'reconnect_spotify',
        fallbackEligible: true,
      };
      return null;
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      this.lastError = classifySpotifyPlaybackError(res.status, body);
      return null;
    }
    const data = await res.json().catch(() => null);
    const devices: SpotifyDevice[] = Array.isArray(data?.devices) ? data.devices : [];
    this.deviceCache = { devices, atMs: Date.now() };
    return devices;
  }

  /**
   * Warm the Connect path while the user is still browsing: refresh
   * the token ahead of expiry and cache the device list, so the tap
   * itself is transfer (only if needed) + play, with no discovery
   * round-trip in between. Fire-and-forget; never throws.
   */
  async warmConnect(): Promise<void> {
    try {
      const [token] = await Promise.all([
        getValidSpotifyAccessToken(),
        this.loadLastUsedDeviceId(),
      ]);
      if (!token) return;
      await this.listDevices();
    } catch {}
  }

  /**
   * Wake an inactive phone/tablet via the Connect transfer endpoint
   * (PUT /me/player, play:false — prepare must not start audio; the
   * scheduled start owns that instant).
   */
  private async transferToDevice(deviceId: string): Promise<boolean> {
    try {
      const res = await this.apiCall('/me/player', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ device_ids: [deviceId], play: false }),
      });
      if (!res) return false;
      if (res.ok || res.status === 204) {
        // The cached list now lies about is_active; drop it so a
        // later selection re-reads truth instead of re-transferring.
        this.deviceCache = null;
        return true;
      }
      const body = await res.text().catch(() => '');
      this.lastError = classifySpotifyPlaybackError(res.status, body);
      return false;
    } catch (err) {
      this.lastError = networkPlaybackError((err as any)?.code === 'timeout');
      return false;
    }
  }

  /**
   * Resolve + pre-arm the Connect device for a track: select per
   * spotifyConnect rules, transfer if the phone is inactive. Sets
   * lastError and returns null on any failure.
   */
  private async armConnectDevice(forceFreshDevices = false): Promise<string | null> {
    const [devices, lastUsed] = await Promise.all([
      this.listDevices(forceFreshDevices),
      this.loadLastUsedDeviceId(),
    ]);
    if (!devices) return null; // lastError already set (auth/network)
    const selection = selectConnectDevice(devices, lastUsed);
    if (!selection.ok) {
      this.lastError = noDeviceError(selection.reason);
      return null;
    }
    const { deviceId, needsTransfer } = selection.choice;
    if (needsTransfer) {
      const transferred = await this.transferToDevice(deviceId);
      if (!transferred) return null;
    }
    this.rememberDevice(deviceId);
    return deviceId;
  }

  private startPolling(expectedSongId: string, generation: number) {
    this.stopPolling();
    const startedUri = this.connectStartedUri;
    let seen = false;
    let ownDurationMs = 0;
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
        const pollStartedAtMs = Date.now();
        const res = await this.apiCall('/me/player', {}, 5000);
        if (!res || res.status !== 200) return;
        const data = await res.json();
        if (this.currentGeneration !== generation) return;
        const outcome = startedUri
          ? connectPollOutcome({
              startedUri,
              seen,
              lastPositionMs: this.lastPositionMs,
              durationMs: ownDurationMs,
              data,
            })
          : 'mine';
        if (outcome !== 'mine') {
          this.stopPolling();
          this.isPlayingState = false;
          if (this.confirmedTrack) this.confirmedTrack.status = 'paused';
          // Whatever plays now was not started here: never pause it.
          if (data.item?.uri !== startedUri) this.connectStartedUri = null;
          this.currentStatusCallback?.({
            isLoaded: true,
            playing: false,
            positionMillis: outcome === 'finished' ? ownDurationMs : this.lastPositionMs,
            durationMillis: ownDurationMs,
            didJustFinish: outcome === 'finished',
            songId: expectedSongId,
          });
          return;
        }
        const itemUri = data.item?.linked_from?.uri ?? data.item?.uri;
        if (startedUri && (itemUri === startedUri || data.item?.uri === startedUri)) {
          seen = true;
          ownDurationMs = data.item?.duration_ms ?? 0;
        }
        this.isPlayingState = data.is_playing ?? false;
        this.lastPositionMs = data.progress_ms ?? 0;
        // progress_ms was sampled on Spotify's side during the
        // request, not when the response landed here. Anchoring
        // extrapolation at response time made every Connect position
        // read lag reality by the API round-trip (~0.3-1s) — the
        // drift math then "corrected" toward a stale target and a
        // real ~1s offset read as in-sync. Midpoint is the honest
        // local estimate of the sample instant.
        this.lastPollAtMs = Math.round((pollStartedAtMs + Date.now()) / 2);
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
      } catch {
        // Polling failure is silent; the next tick retries.
      }
    }, 1500);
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
    this.lastError = null;
    const gen = ++this.currentGeneration;
    const stale = () => gen !== this.currentGeneration;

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
    this.preparedViaStream = false;

    // Token + stored tier in parallel (both are local/memoised reads
    // in the common case; neither should serialise behind the other).
    const [token, storedTokens] = await Promise.all([
      getValidSpotifyAccessToken(),
      getStoredSpotifyTokens(),
    ]);
    if (stale()) return false;

    // 1. In-app stream, when the selector resolved one (cross-match
    //    fallback / paired shared stream). Connect-first solo picks
    //    arrive WITHOUT an audioUrl, so they take path 2.
    if (track.audioUrl) {
      const ok = await audiusProvider.prepare(track, onStatusUpdate, timeoutMs);
      if (stale()) return false;
      if (ok) {
        this.preparedViaStream = true;
        this.confirmedTrack = {
          songId,
          source: 'spotify',
          audioUrl: track.audioUrl,
          uri,
          generation: gen,
          status: 'ready',
        };
        return true;
      }
      // Stream failed: fall through to Connect if we can — a dead
      // cross-match must not kill a track Spotify itself can play.
      if (!token || !uri) {
        this.lastError = networkPlaybackError(false);
        return false;
      }
    }

    // 2. Spotify Connect. Requires Premium; a KNOWN-free tier fails
    //    fast here instead of burning a device lookup + doomed play.
    //    A hidden plan (product undefined — Spotify strips it in
    //    Development Mode) is unknown, not free: attempt Connect and
    //    let Spotify's answer classify itself.
    if (!uri) {
      this.lastError = {
        kind: 'invalid_track',
        title: 'Track Unavailable',
        message: 'That Spotify track can’t be played here. Try another song.',
        action: 'none',
        fallbackEligible: true,
      };
      return false;
    }
    if (!token) {
      this.lastError = {
        kind: 'not_connected',
        title: 'Spotify Not Connected',
        message: 'Connect your Spotify account to play Spotify tracks.',
        action: 'reconnect_spotify',
        fallbackEligible: true,
      };
      return false;
    }
    if (isKnownFreeProduct(storedTokens?.product)) {
      this.lastError = premiumRequiredError(false);
      return false;
    }

    const deviceId = await this.armConnectDevice();
    if (stale()) return false;
    if (!deviceId) return false; // lastError set by armConnectDevice
    this.connectDeviceId = deviceId;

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
    const track = this.confirmedTrack;
    const gen = this.currentGeneration;
    const cmd = this.command(true);

    if (this.preparedViaStream || !track.uri) {
      if (track.audioUrl) {
        const ok = await audiusProvider.playPrepared(trackId, positionMs);
        if (cmd !== this.commandSeq) return ok && this.stillWanted(trackId);
        if (ok) {
          track.status = 'playing';
          this.isPlayingState = true;
          this.lastPositionMs = positionMs;
        }
        return ok;
      }
      return false;
    }

    const uri = track.uri;
    const storedTokens = await getStoredSpotifyTokens().catch(() => null);

    // One play attempt on a given device; classifies the outcome so
    // the caller can decide whether a rediscovery retry is sane.
    const attemptPlay = async (
      deviceId: string
    ): Promise<'ok' | 'device_gone' | 'failed'> => {
      try {
        const res = await this.apiCall(
          `/me/player/play?device_id=${encodeURIComponent(deviceId)}`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              uris: [uri],
              position_ms: Math.max(0, Math.round(positionMs)),
            }),
          }
        );
        if (!res) {
          this.lastError = {
            kind: 'auth_expired',
            title: 'Spotify Session Expired',
            message: 'Your Spotify login expired. Reconnect Spotify, then tap the track again.',
            action: 'reconnect_spotify',
            fallbackEligible: true,
          };
          return 'failed';
        }
        if (res.ok || res.status === 204) return 'ok';
        const body = await res.text().catch(() => '');
        const classified = classifySpotifyPlaybackError(res.status, body, {
          product: storedTokens?.product,
        });
        this.lastError = classified;
        if (res.status === 404 || classified.kind === 'no_device') {
          return 'device_gone';
        }
        if (res.status === 429) {
          const retryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after'));
          if (retryAfterMs !== undefined && retryAfterMs <= 2000) {
            await new Promise((r) => setTimeout(r, retryAfterMs));
            return 'device_gone'; // reuse the single-retry path below
          }
        }
        return 'failed';
      } catch (err) {
        this.lastError = networkPlaybackError((err as any)?.code === 'timeout');
        return 'failed';
      }
    };

    let deviceId = this.connectDeviceId;
    if (!deviceId) {
      deviceId = await this.armConnectDevice();
      if (!deviceId) return false;
    }

    if (cmd !== this.commandSeq) return this.stillWanted(trackId);

    let outcome = await attemptPlay(deviceId);
    if (outcome === 'device_gone' && cmd === this.commandSeq) {
      // The pre-armed device vanished (Spotify app killed, transfer
      // raced) or a short rate-limit window passed: rediscover with
      // a fresh list, transfer if needed, retry exactly once. This
      // is the difference between a tap that works and a toast.
      this.deviceCache = null;
      const retryDeviceId = await this.armConnectDevice(true);
      if (retryDeviceId && cmd === this.commandSeq) {
        outcome = await attemptPlay(retryDeviceId);
        deviceId = retryDeviceId;
      }
    }

    if (cmd !== this.commandSeq) {
      if (outcome === 'ok' && !this.wantsPlay) {
        if (this.confirmedTrack === track) {
          // Paused, not replaced: a later resume can still control it.
          this.connectDeviceId = deviceId;
          this.connectStartedUri = uri;
        }
        await this.silenceDevice(deviceId);
      }
      return this.stillWanted(trackId);
    }

    if (outcome === 'ok') {
      this.connectDeviceId = deviceId;
      this.connectStartedUri = uri;
      this.rememberDevice(deviceId);
      track.status = 'playing';
      this.isPlayingState = true;
      this.lastPositionMs = positionMs;
      this.lastPollAtMs = Date.now();
      this.lastError = null;
      this.startPolling(trackId, gen);
      return true;
    }

    // Connect failed: an in-app stream, if this track carries one,
    // is still better than silence. It was never prepared (Connect
    // was the prepared path), so prepare it now before playing.
    if (track.audioUrl) {
      const preparedStream = await audiusProvider.prepare(
        {
          id: trackId,
          title: '',
          artist: '',
          thumbnail: '',
          duration: 0,
          source: 'spotify',
          audioUrl: track.audioUrl,
          uri,
        },
        this.currentStatusCallback ?? undefined,
        10000
      );
      if (cmd !== this.commandSeq) return this.stillWanted(trackId);
      const ok = preparedStream
        ? await audiusProvider.playPrepared(trackId, positionMs)
        : false;
      if (ok) {
        track.status = 'playing';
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
    const cmd = this.command(true);
    const prepared = await this.prepare(track, onStatusUpdate);
    if (!prepared) return false;
    if (cmd !== this.commandSeq) return this.stillWanted(track.id);
    return this.playPrepared(track.id, positionMs);
  }

  async pause(): Promise<void> {
    this.command(false);
    this.stopPolling();
    if (this.confirmedTrack?.audioUrl && this.preparedViaStream) {
      return audiusProvider.pause();
    }
    // R2-2: only pause Connect playback we started, on its device.
    if (!this.canControlConnect()) {
      if (this.confirmedTrack) this.confirmedTrack.status = 'paused';
      this.isPlayingState = false;
      return;
    }
    try {
      await this.apiCall(
        `/me/player/pause?device_id=${encodeURIComponent(this.connectDeviceId!)}`,
        { method: 'PUT' },
        5000
      );
      if (this.confirmedTrack) this.confirmedTrack.status = 'paused';
      this.isPlayingState = false;
    } catch (err) {
      console.warn('[SpotifyProvider] pause error:', err);
    }
  }

  async resume(): Promise<boolean> {
    const cmd = this.command(true);
    if (this.confirmedTrack?.audioUrl && this.preparedViaStream) {
      const ok = await audiusProvider.resume();
      if (ok && this.confirmedTrack) this.confirmedTrack.status = 'playing';
      return ok;
    }
    if (!this.canControlConnect()) return false;
    const deviceId = this.connectDeviceId!;
    try {
      const res = await this.apiCall(
        `/me/player/play?device_id=${encodeURIComponent(this.connectDeviceId!)}`,
        { method: 'PUT' }
      );
      if (res && (res.ok || res.status === 204)) {
        if (cmd !== this.commandSeq) {
          if (!this.wantsPlay) await this.silenceDevice(deviceId);
          return this.wantsPlay;
        }
        if (this.confirmedTrack) {
          this.confirmedTrack.status = 'playing';
          this.startPolling(this.confirmedTrack.songId, this.currentGeneration);
        }
        this.isPlayingState = true;
        return true;
      }
      if (res) {
        const body = await res.text().catch(() => '');
        this.lastError = classifySpotifyPlaybackError(res.status, body);
      }
      return false;
    } catch (err) {
      this.lastError = networkPlaybackError((err as any)?.code === 'timeout');
      return false;
    }
  }

  async seek(positionMs: number): Promise<void> {
    if (this.confirmedTrack?.audioUrl && this.preparedViaStream) {
      return audiusProvider.seek(positionMs);
    }
    if (!this.canControlConnect()) return;
    try {
      await this.apiCall(
        `/me/player/seek?position_ms=${Math.max(0, Math.round(positionMs))}&device_id=${encodeURIComponent(this.connectDeviceId!)}`,
        { method: 'PUT' },
        5000
      );
      this.lastPositionMs = positionMs;
      this.lastPollAtMs = Date.now();
    } catch (err) {
      console.warn('[SpotifyProvider] seek error:', err);
    }
  }

  async getPosition(): Promise<number> {
    if (this.confirmedTrack?.audioUrl && this.preparedViaStream) {
      return audiusProvider.getPosition();
    }
    // Connect mode: extrapolate from the last poll while playing
    // instead of returning a value up to 1.5s stale — the tick/drift
    // math is only as good as this number.
    if (this.isPlayingState && this.lastPollAtMs > 0) {
      const extrapolated = this.lastPositionMs + (Date.now() - this.lastPollAtMs);
      return Math.min(extrapolated, this.lastPositionMs + 2000);
    }
    return this.lastPositionMs;
  }

  async getDuration(): Promise<number | null> {
    if (this.confirmedTrack?.audioUrl && this.preparedViaStream) {
      return audiusProvider.getDuration();
    }
    return null;
  }

  async unload(): Promise<void> {
    this.command(false);
    this.stopPolling();
    const viaStream = !!this.confirmedTrack?.audioUrl && this.preparedViaStream;
    const deviceId = this.canControlConnect() ? this.connectDeviceId : null;
    // Forget the song before waiting on the network, so one picked
    // meanwhile is not wiped when the request returns.
    this.confirmedTrack = null;
    this.connectStartedUri = null;
    this.connectDeviceId = null;
    this.preparedViaStream = false;
    this.isPlayingState = false;
    this.currentGeneration++;
    this.currentStatusCallback = null;
    if (viaStream) await audiusProvider.unload();
    else if (deviceId) await this.silenceDevice(deviceId);
  }

  isPlayerActive(): boolean {
    if (this.confirmedTrack?.audioUrl && this.preparedViaStream) {
      return audiusProvider.isPlayerActive();
    }
    return this.confirmedTrack !== null;
  }

  getActiveTrack(): ActiveTrackInfo | null {
    if (this.confirmedTrack?.audioUrl && this.preparedViaStream) {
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
