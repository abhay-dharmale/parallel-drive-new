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
import { isValidYouTubeVideoId } from './validation';
import {
  YT_BRIDGE_WAIT_MS,
  YT_CONFIRM_PLAY_MS,
  shouldRetryCue,
  ytPrepareBudgetMs,
} from './youtubeTimeouts';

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
  hasEverBeenReady: () => boolean;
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
  // When lastPositionMs was sampled from the player. Position reads
  // cross the WebView bridge and can lag or time out; projecting the
  // last sample forward while the player reports 'playing' keeps the
  // sync engine's position estimates (outgoing ticks and the local
  // side of drift checks) fresh instead of up to a poll-cycle stale.
  private lastPositionReadAtMs = 0;
  private isPlayingState = false;
  private lastKnownPlayerState: YouTubePlayerState = 'unstarted';
  private currentTrackDurationSec?: number;
  // The single source of truth for what the app WANTS the player to do.
  // The host's re-assert pulse reads this (instead of app state), and
  // play/pause commands are verified against real player states.
  private desiredPlaying = false;
  // Newest prepare/play/pause/unload. Anything older that is still
  // waiting on the WebView stops, instead of sending one more command.
  private commandSeq = 0;
  private stateWaiters: Array<{
    states: YouTubePlayerState[];
    resolve: (ok: boolean) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  registerBridge(bridge: YouTubePlayerBridge | null): void {
    this.bridge = bridge;
  }

  isPlayDesired(): boolean {
    return this.desiredPlaying;
  }

  /** Cold = iframe has never reported ready this session (or no host
   * mounted yet). Drives every start budget (youtubeTimeouts). */
  isColdStart(): boolean {
    return !this.bridge || !this.bridge.hasEverBeenReady();
  }

  /** The iframe's last reported state — surfaced in the player card
   * when a start stalls, so a stuck start is self-diagnosing ("video
   * cued — tap play") instead of indistinguishable grey dots. */
  getPlayerState(): YouTubePlayerState {
    return this.lastKnownPlayerState;
  }

  /** Resolves true when the player reports one of `states`, false on timeout. */
  private waitForPlayerState(
    states: YouTubePlayerState[],
    timeoutMs: number
  ): Promise<boolean> {
    if (states.includes(this.lastKnownPlayerState)) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const waiter = {
        states,
        resolve,
        timer: setTimeout(() => {
          this.stateWaiters = this.stateWaiters.filter((w) => w !== waiter);
          resolve(false);
        }, timeoutMs),
      };
      this.stateWaiters.push(waiter);
    });
  }

  onPlayerStateChange(state: YouTubePlayerState): void {
    this.lastKnownPlayerState = state;
    // Settle any command verifications waiting on this state
    if (this.stateWaiters.length > 0) {
      const remaining: typeof this.stateWaiters = [];
      for (const waiter of this.stateWaiters) {
        if (waiter.states.includes(state)) {
          clearTimeout(waiter.timer);
          waiter.resolve(true);
        } else {
          remaining.push(waiter);
        }
      }
      this.stateWaiters = remaining;
    }
    // Reconcile reported state against intent. The iframe can drift from
    // the app's desired state (a dropped postMessage, a tap inside the
    // player page, a WebView reload). Previously that drift was permanent
    // and poisoned every later command; now the provider corrects it and
    // never reports a "playing" the app didn't ask for.
    if (state === 'playing' && !this.desiredPlaying && this.bridge) {
      void this.bridge.pause().catch(() => {});
      return; // do not report a playing state nobody requested
    }
    if (
      (state === 'paused' || state === 'cued' || (state as string) === 'video cued') &&
      this.desiredPlaying &&
      this.bridge &&
      this.confirmedTrack &&
      this.confirmedTrack.status !== 'error'
    ) {
      void this.bridge.play().catch(() => {});
    }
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
          songId: this.confirmedTrack?.songId,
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
          songId: this.confirmedTrack?.songId,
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
          songId: this.confirmedTrack?.songId,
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
        songId: this.confirmedTrack?.songId,
        error,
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
      const pollStartedAtMs = Date.now();
      try {
        const [currSec, durSec] = await Promise.all([
          this.bridge.getCurrentTime(),
          this.bridge.getDuration(),
        ]);

        this.lastPositionMs = Math.round(currSec * 1000);
        // Sampled inside the WebView during the bridge round-trip;
        // anchor projection at its midpoint, not at return time.
        this.lastPositionReadAtMs = Math.round((pollStartedAtMs + Date.now()) / 2);
        const durationMs = Math.round(durSec * 1000);

        if (this.currentStatusCallback) {
          this.currentStatusCallback({
            isLoaded: true,
            // Report the iframe-CONFIRMED state, not the optimistic flag:
            // the poll used to re-assert "playing" from a value set before
            // the player ever confirmed, so the UI insisted a silent
            // player was playing.
            playing: this.lastKnownPlayerState === 'playing',
            positionMillis: this.lastPositionMs,
            durationMillis: durationMs > 0 ? durationMs : 0,
            didJustFinish: false,
            songId: expectedSongId,
          });
        }
      } catch {
        // Bridge query ignored
      } finally {
        this.isPollingQuerying = false;
      }
    }, 1000);
  }

  /**
   * Forgiving play confirmation. The old hard 2.5s window failed the
   * whole play whenever a cold WebView iframe took longer to report
   * 'playing' (first load, ad preroll, slow network) — and the failure
   * stranded the UI in an error state nothing recovered from, even
   * when the player started at 3–4s. Now: watch for up to 8s, treat
   * 'buffering' as progress (no command retry needed), retry the play
   * command once if the player sits silent, and if it still hasn't
   * confirmed, return 'pending' instead of failure — desiredPlaying
   * stays set, so the host re-assert and the state reconcile keep
   * pushing, and the player's own late 'playing' event settles the UI
   * through the status callback.
   */
  private async confirmPlayStarted(
    cmd: number
  ): Promise<'confirmed' | 'pending' | 'superseded'> {
    // Read through a fresh local each time: the field is mutated by
    // onPlayerStateChange between awaits, which TS's narrowing can't see.
    const state = (): YouTubePlayerState => this.lastKnownPlayerState;
    const deadline = Date.now() + YT_CONFIRM_PLAY_MS;
    let retried = false;
    while (Date.now() < deadline) {
      if (cmd !== this.commandSeq) return 'superseded';
      if (state() === 'playing') return 'confirmed';
      const remaining = deadline - Date.now();
      await this.waitForPlayerState(['playing'], Math.min(2500, remaining));
      if (cmd !== this.commandSeq) return 'superseded';
      if (state() === 'playing') return 'confirmed';
      if (!retried && state() !== 'buffering' && this.bridge) {
        retried = true;
        await this.bridge.play().catch(() => {});
      }
    }
    return state() === 'playing' ? 'confirmed' : 'pending';
  }

  // ─── IMusicProvider Implementation ──────────────────────────────────────────

  async prepare(
    track: UnifiedTrack,
    onStatusUpdate?: StatusCallback,
    timeoutMs = ytPrepareBudgetMs(true)
  ): Promise<boolean> {
    const videoId = track.youtubeVideoId || track.id;
    // R2-1 defence in depth: the iframe library interpolates this
    // ID into inline script. Anything but a strict 11-char video ID
    // never reaches the WebView, whatever path produced the track.
    if (!isValidYouTubeVideoId(videoId)) return false;

    if (onStatusUpdate) {
      this.currentStatusCallback = onStatusUpdate;
    }

    const gen = ++this.currentGeneration;
    this.commandSeq++;
    this.currentTrackDurationSec = track.duration;
    this.desiredPlaying = false;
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
    while (!this.bridge && waitedMs < YT_BRIDGE_WAIT_MS) {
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
    // timeoutMs is a caller cap, never a fuse shorter than the cold
    // window: a cap below the prepare budget is raised to it, so a
    // connected-flow 10s budget cannot strangle a 22s cold boot.
    const coldAtStart = this.isColdStart();
    const budgetMs = Math.max(timeoutMs, ytPrepareBudgetMs(coldAtStart));
    const cueWithBudget = () =>
      Promise.race([
        this.bridge!.cueVideo(videoId, gen).catch(() => false),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), budgetMs)),
      ]);
    let cued = await cueWithBudget();
    if (gen !== this.currentGeneration) return false;
    // One automatic retry on a cold cue failure: the first cue can
    // race WebView boot; by retry time the iframe is usually ready
    // and the warm cue path answers in seconds. Error surfaces only
    // after the retry also fails.
    if (shouldRetryCue({ cued, coldAtStart, alreadyRetried: false })) {
      cued = await cueWithBudget();
    }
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

  /** A start was overtaken: is this song still meant to be playing? */
  private stillWanted(trackId: string): boolean {
    return this.desiredPlaying && this.confirmedTrack?.songId === trackId;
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
    const cmd = ++this.commandSeq;
    this.lastPositionMs = positionMs;
    this.lastPositionReadAtMs = Date.now();
    this.desiredPlaying = true;

    if (!this.bridge) {
      return false;
    }

    // Already confirmed playing this track — nothing to verify.
    if (this.isPlayingState && this.lastKnownPlayerState === 'playing') {
      this.startPolling(trackId, gen);
      this.confirmedTrack.status = 'playing';
      return true;
    }
    // Force verification to wait for a FRESH 'playing' event: a stale
    // lastKnownPlayerState of 'playing' (left over from before a dropped
    // pause) used to make waitForPlayerState pass instantly for a player
    // that was actually silent.
    this.lastKnownPlayerState = 'buffering';

    try {
      if (positionMs > 0) {
        await this.bridge.seekTo(positionMs / 1000);
        if (cmd !== this.commandSeq) return this.stillWanted(trackId);
      }
      await this.bridge.play();
    } catch (err) {
      console.warn('[YouTubeProvider] playPrepared error:', err);
      return false;
    }
    if (cmd !== this.commandSeq) return this.stillWanted(trackId);

    this.startPolling(trackId, gen);

    // VERIFY the command landed — but forgivingly (see
    // confirmPlayStarted): an unconfirmed start is 'pending', not a
    // failure. The track stays 'ready', the UI is told honestly that
    // nothing is audible yet, and the player's late 'playing' event
    // settles everything. Returning false here used to strand the app
    // in an error state for a player that started a second later.
    const outcome = await this.confirmPlayStarted(cmd);
    if (outcome === 'superseded') return this.stillWanted(trackId);
    if (outcome === 'confirmed') {
      this.confirmedTrack.status = 'playing';
    } else {
      this.confirmedTrack.status = 'ready';
      if (this.currentStatusCallback) {
        this.currentStatusCallback({
          isLoaded: true,
          playing: false,
          positionMillis: this.lastPositionMs,
          durationMillis: this.currentTrackDurationSec ? this.currentTrackDurationSec * 1000 : 0,
          didJustFinish: false,
          songId: trackId,
        });
      }
    }
    return true;
  }

  async play(
    track: UnifiedTrack,
    positionMs?: number,
    onStatusUpdate?: StatusCallback
  ): Promise<boolean> {
    const preparing = this.prepare(track, onStatusUpdate);
    const cmd = this.commandSeq;
    if (!(await preparing)) return false;
    if (cmd !== this.commandSeq) return this.stillWanted(track.id);
    return this.playPrepared(track.id, positionMs);
  }

  async pause(): Promise<void> {
    const cmd = ++this.commandSeq;
    this.desiredPlaying = false;
    let confirmed = this.lastKnownPlayerState === 'paused' || this.lastKnownPlayerState === 'ended';
    if (this.bridge) {
      try {
        await this.bridge.pause();
        // Verify: a dropped prop transition used to leave the iframe
        // playing while the app showed paused — the "pause doesn't stop
        // it" bug. Polling stays alive during verification (it used to be
        // stopped first, leaving a state event as the only witness).
        confirmed = await this.waitForPlayerState(['paused', 'ended'], 1500);
        if (!confirmed && cmd === this.commandSeq) {
          // One retry — the host bridge pulses the prop, which recovers
          // the stuck-state case.
          await this.bridge.pause();
          confirmed = await this.waitForPlayerState(['paused', 'ended'], 1000);
        }
      } catch {}
    }
    // A resume or a new song took over while this waited.
    if (cmd !== this.commandSeq) return;
    this.stopPolling();
    if (this.confirmedTrack) this.confirmedTrack.status = 'paused';
    this.isPlayingState = false;
    if (!confirmed && this.currentStatusCallback) {
      // The pause could not be confirmed: report the player's REAL state
      // so the UI stops claiming a pause that never happened.
      this.currentStatusCallback({
        isLoaded: true,
        playing: this.lastKnownPlayerState === 'playing',
        positionMillis: this.lastPositionMs,
        durationMillis: this.currentTrackDurationSec ? this.currentTrackDurationSec * 1000 : 0,
        didJustFinish: false,
        songId: this.confirmedTrack?.songId,
      });
    }
  }

  async resume(): Promise<boolean> {
    if (this.bridge && this.confirmedTrack) {
      const cmd = ++this.commandSeq;
      const trackId = this.confirmedTrack.songId;
      this.desiredPlaying = true;
      try {
        if (this.isPlayingState && this.lastKnownPlayerState === 'playing') {
          this.startPolling(this.confirmedTrack.songId, this.currentGeneration);
          this.confirmedTrack.status = 'playing';
          return true;
        }
        this.lastKnownPlayerState = 'buffering';
        await this.bridge.play();
        if (cmd !== this.commandSeq) return this.stillWanted(trackId);
        this.startPolling(this.confirmedTrack.songId, this.currentGeneration);
        // Same forgiving confirmation as playPrepared: 'pending' is a
        // success-with-patience, not a failure — returning false made
        // the caller tear down and re-cue from zero, which converted
        // slow starts into permanent ones.
        const outcome = await this.confirmPlayStarted(cmd);
        if (outcome === 'superseded') return this.stillWanted(trackId);
        if (outcome === 'confirmed') {
          this.confirmedTrack.status = 'playing';
        } else {
          this.confirmedTrack.status = 'ready';
        }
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
        this.lastPositionReadAtMs = Date.now();
      } catch (err) {
        console.warn('[YouTubeProvider] seek error:', err);
      }
    }
  }

  /**
   * The last sampled position projected forward to "now" while the
   * player is playing. The projection is capped at 3s: if the player
   * silently stalled, the next real poll read (≤1s away) corrects the
   * sample, and the cap bounds how far a stale sample can run ahead.
   */
  private projectedPositionMs(): number {
    if (this.lastKnownPlayerState === 'playing' && this.lastPositionReadAtMs > 0) {
      const elapsed = Date.now() - this.lastPositionReadAtMs;
      return this.lastPositionMs + Math.min(Math.max(elapsed, 0), 3000);
    }
    return this.lastPositionMs;
  }

  async getPosition(): Promise<number> {
    if (this.bridge) {
      try {
        const readStartedAtMs = Date.now();
        const sec = await this.bridge.getCurrentTime();
        this.lastPositionMs = Math.round(sec * 1000);
        this.lastPositionReadAtMs = Math.round((readStartedAtMs + Date.now()) / 2);
        // Return the position projected to now, not the raw sample:
        // callers compare it against a target computed for "now".
        return this.projectedPositionMs();
      } catch {
        // Read timed out / bridge busy: fall back to the projected
        // sample instead of the raw last value, which could be a
        // full poll cycle old and read as phantom drift.
        return this.projectedPositionMs();
      }
    }
    return this.projectedPositionMs();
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
    this.desiredPlaying = false;
    this.isPlayingState = false;
    this.lastKnownPlayerState = 'unstarted';
    this.lastPositionMs = 0;
    this.lastPositionReadAtMs = 0;
    this.stopPolling();
    if (this.stateWaiters.length > 0) {
      for (const waiter of this.stateWaiters) {
        clearTimeout(waiter.timer);
        waiter.resolve(false);
      }
      this.stateWaiters = [];
    }
    // Forget the song BEFORE waiting for the player to stop: that can
    // take seconds, and a song picked meanwhile must not be wiped.
    this.confirmedTrack = null;
    this.currentTrackDurationSec = undefined;
    this.currentGeneration++;
    this.currentStatusCallback = null;
    await this.pause().catch(() => {});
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
