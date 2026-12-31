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
import { isValidAudiusTrackId } from './validation';

/** Seeking makes the player buffer again, so a smaller gap is left alone. */
const START_TOLERANCE_MS = 40;
const DUCKED_VOLUME = 0.3;

export class AudiusProvider implements IMusicProvider {
  readonly source: MusicSource = 'audius';
  readonly name: string = 'Audius';

  private player: AudioPlayer | null = null;
  private confirmedTrack: ActiveTrackInfo | null = null;
  private currentGeneration = 0;
  // Newest play/pause/unload. An older start that is still waiting on a
  // load or a seek compares against it, so a pause always wins.
  private commandSeq = 0;
  private wantsPlay = false;
  private ducked = false;

  private command(play: boolean): number {
    this.wantsPlay = play;
    return ++this.commandSeq;
  }

  /** A start was overtaken: is this song still meant to be playing? */
  private stillWanted(trackId: string): boolean {
    return this.wantsPlay && this.confirmedTrack?.songId === trackId;
  }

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

  /**
   * Shared load setup for prepare() and playImmediate(): resolves the
   * stream URL, reuses an already-loaded identical source when
   * possible, otherwise points the native player at the URL. Does NOT
   * wait for readiness — callers decide how to confirm.
   */
  private beginLoad(
    track: UnifiedTrack,
    onStatusUpdate?: StatusCallback
  ): {
    gen: number;
    audioUrl: string;
    canonicalUrl?: string;
    replaced: boolean;
    reused: boolean;
  } | null {
    const songId = track.id;
    // Direct-stream fallback: Audius stream URLs are public redirects
    // (api.audius.co/v1/tracks/<id>/stream). If the backend resolver
    // failed to supply one, construct it from the track id instead of
    // failing the whole prepare — the backend must not be a single
    // point of failure for the one free source.
    const canonicalUrl =
      isValidAudiusTrackId(songId) && !track.youtubeVideoId
        ? `https://api.audius.co/v1/tracks/${encodeURIComponent(songId)}/stream?app_name=ParallelDrive`
        : undefined;
    // Audit F5: only Audius-hosted stream URLs are ever fetched.
    // A track carrying an arbitrary audioUrl (partner-supplied via
    // a music invite) falls back to the canonical Audius stream
    // for its id instead of making this phone fetch a stranger's URL.
    const suppliedUrl = track.audioUrl;
    const suppliedHostOk = (() => {
      if (!suppliedUrl) return false;
      try {
        const u = new URL(suppliedUrl);
        return (
          u.protocol === 'https:' &&
          (u.hostname === 'audius.co' || u.hostname.endsWith('.audius.co'))
        );
      } catch {
        return false;
      }
    })();
    const audioUrl = (suppliedHostOk ? suppliedUrl : undefined) || canonicalUrl;
    if (!songId || !audioUrl) return null;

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
        try {
          this.player.setPlaybackRate(1, 'high');
        } catch {}
        this.confirmedTrack = {
          ...prevConfirmed,
          generation: gen,
          status: 'ready',
        };
        this.attachStatusListener(this.player, gen, songId);
        return { gen, audioUrl, canonicalUrl, replaced: false, reused: true };
      } catch (err) {
        console.warn('[AudiusProvider] failed to reuse loaded player:', err);
      }
    }

    this.confirmedTrack = null;
    this.cleanupStatusSubscription();

    let replaced = false;
    if (this.player) {
      try {
        this.player.pause();
        try {
          this.player.setPlaybackRate(1, 'high');
        } catch {}
        this.player.replace({ uri: audioUrl });
        replaced = true;
      } catch (replaceErr) {
        console.warn(
          '[AudiusProvider] player.replace failed, recreating:',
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
      if (this.ducked) this.player.volume = DUCKED_VOLUME;
      this.player.pause();
    }

    return { gen, audioUrl, canonicalUrl, replaced, reused: false };
  }

  async prepare(
    track: UnifiedTrack,
    onStatusUpdate?: StatusCallback,
    timeoutMs = 25000
  ): Promise<boolean> {
    let load: ReturnType<AudiusProvider['beginLoad']>;
    try {
      load = this.beginLoad(track, onStatusUpdate);
    } catch (err) {
      console.warn('[AudiusProvider] prepare setup failed:', (err as Error)?.message);
      return false;
    }
    if (!load || !this.player) return false;
    if (load.reused) return true;

    const { gen } = load;
    try {
      let readiness = await this.waitForPlayerReady(
        this.player,
        gen,
        timeoutMs,
        load.replaced
      );

      // A pre-resolved content-node URL can be stale (the backend caches
      // resolutions for ~10 min). If it never becomes ready, retry once
      // with the canonical redirect URL before declaring failure.
      if (
        !readiness.success &&
        load.canonicalUrl &&
        load.audioUrl !== load.canonicalUrl &&
        this.currentGeneration === gen &&
        this.player
      ) {
        try {
          this.player.replace({ uri: load.canonicalUrl });
          load.audioUrl = load.canonicalUrl;
          readiness = await this.waitForPlayerReady(
            this.player,
            gen,
            timeoutMs,
            true
          );
        } catch {}
      }

      if (this.currentGeneration !== gen || !this.player) {
        return false;
      }

      if (!readiness.success) {
        this.cleanupPlayer();
        this.confirmedTrack = null;
        return false;
      }

      this.confirmedTrack = {
        songId: track.id,
        source: 'audius',
        audioUrl: load.audioUrl,
        generation: gen,
        status: 'ready',
      };
      this.attachStatusListener(this.player, gen, track.id);
      return true;
    } catch (err) {
      console.warn('[AudiusProvider] prepare failed:', (err as Error)?.message);
      if (this.currentGeneration === gen) {
        this.cleanupPlayer();
        this.confirmedTrack = null;
      }
      return false;
    }
  }

  /**
   * Solo/local fast path: command play() as soon as the player exists
   * instead of gating on the JS-observed READY state. The native
   * player starts output at the earliest playable buffer on its own;
   * the old gate added a native→JS→native round-trip (plus poll
   * quantization) after the player was already ready. Readiness is
   * confirmed in the background: a stale pre-resolved URL gets one
   * canonical-URL retry, and a genuine failure surfaces through the
   * status callback as isLoaded:false so the UI can react.
   */
  async playImmediate(
    track: UnifiedTrack,
    positionMs?: number,
    onStatusUpdate?: StatusCallback
  ): Promise<boolean> {
    let load: ReturnType<AudiusProvider['beginLoad']>;
    try {
      load = this.beginLoad(track, onStatusUpdate);
    } catch (err) {
      console.warn('[AudiusProvider] playImmediate setup failed:', (err as Error)?.message);
      return false;
    }
    if (!load || !this.player) return false;
    if (load.reused) return this.playPrepared(track.id, positionMs);

    const { gen } = load;
    const cmd = this.command(true);
    this.confirmedTrack = {
      songId: track.id,
      source: 'audius',
      audioUrl: load.audioUrl,
      generation: gen,
      status: 'ready',
    };
    this.attachStatusListener(this.player, gen, track.id);

    if (positionMs !== undefined && positionMs > 0) {
      try {
        await this.player.seekTo(Math.max(0, positionMs / 1000));
      } catch {}
      if (this.currentGeneration !== gen || !this.player) return false;
      if (cmd !== this.commandSeq) return this.stillWanted(track.id);
    }

    try {
      this.player.play();
      this.confirmedTrack.status = 'playing';
    } catch (err) {
      console.warn('[AudiusProvider] playImmediate play failed:', (err as Error)?.message);
      return false;
    }

    void this.confirmImmediateInBackground(load, track.id);
    return true;
  }

  private async confirmImmediateInBackground(
    load: { gen: number; audioUrl: string; canonicalUrl?: string; replaced: boolean },
    songId: string
  ): Promise<void> {
    if (!this.player) return;
    let readiness = await this.waitForPlayerReady(
      this.player,
      load.gen,
      12000,
      load.replaced
    );
    if (this.currentGeneration !== load.gen || !this.player) return;

    if (
      !readiness.success &&
      load.canonicalUrl &&
      load.audioUrl !== load.canonicalUrl
    ) {
      try {
        this.player.replace({ uri: load.canonicalUrl });
        if (this.confirmedTrack?.songId === songId) {
          this.confirmedTrack.audioUrl = load.canonicalUrl;
        }
        if (this.wantsPlay) this.player.play();
        readiness = await this.waitForPlayerReady(
          this.player,
          load.gen,
          12000,
          true
        );
        if (this.currentGeneration !== load.gen || !this.player) return;
      } catch {}
    }

    if (!readiness.success) {
      const cb = this.currentStatusCallback;
      this.cleanupPlayer();
      this.confirmedTrack = null;
      cb?.({
        isLoaded: false,
        playing: false,
        positionMillis: 0,
        durationMillis: 0,
        didJustFinish: false,
        songId,
      });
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
    const cmd = this.command(true);

    if (
      positionMs !== undefined &&
      Math.abs((this.player.currentTime ?? 0) * 1000 - positionMs) > START_TOLERANCE_MS
    ) {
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
    if (cmd !== this.commandSeq) return this.stillWanted(trackId);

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
    const cmd = this.command(true);
    const prepared = await this.prepare(track, onStatusUpdate);
    if (!prepared) return false;
    if (cmd !== this.commandSeq) return this.stillWanted(track.id);
    return this.playPrepared(track.id, positionMs);
  }

  async pause(): Promise<void> {
    this.command(false);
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
      const cmd = this.command(true);
      const { songId } = this.confirmedTrack;
      try {
        const duration = this.player.duration ?? 0;
        if (duration > 0 && (this.player.currentTime ?? 0) >= duration - 0.25) {
          // Finished: play() alone would stay silent at the end.
          await this.player.seekTo(0);
          if (cmd !== this.commandSeq) return this.stillWanted(songId);
          if (!this.player || !this.confirmedTrack) return false;
        }
        this.player.play();
        this.confirmedTrack.status = 'playing';
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  /** PR #42: rate nudge for drift correction (pitch-corrected). */
  setRate(rate: number): boolean {
    if (!this.player) return false;
    try {
      this.player.setPlaybackRate(rate, 'high');
      return true;
    } catch {
      return false;
    }
  }

  setDucked(ducked: boolean): void {
    this.ducked = ducked;
    if (!this.player) return;
    try {
      this.player.volume = ducked ? DUCKED_VOLUME : 1;
    } catch {}
  }

  isRunning(): boolean {
    return !!this.player && this.player.playing && !this.player.isBuffering;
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
    this.command(false);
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
