/**
 * types.ts
 *
 * Core domain contracts for the Parallel Drive polymorphic music engine.
 * Supports multiple streaming providers (Audius, Spotify, YouTube Music)
 * while preserving identical peer-to-peer clock synchronization semantics.
 */

export type MusicSource = 'audius' | 'spotify' | 'youtube';

export interface UnifiedTrack {
  id: string;
  title: string;
  artist: string;
  thumbnail: string;
  duration: number; // in seconds
  source: MusicSource;
  audioUrl?: string; // Audius stream URL
  uri?: string; // Spotify URI (spotify:track:...)
  youtubeVideoId?: string; // YouTube Video ID
}

export interface PlaybackStatus {
  isLoaded: boolean;
  playing: boolean;
  positionMillis: number;
  durationMillis: number;
  didJustFinish: boolean;
  source: MusicSource;
}

export type StatusCallback = (status: {
  isLoaded: boolean;
  playing: boolean;
  positionMillis: number;
  durationMillis: number;
  didJustFinish: boolean;
  /** The track this status belongs to. Providers share a single native
   * player/callback slot, so consumers MUST drop events for a song that
   * is no longer current (stale events used to leak the previous track's
   * duration/position into the scrubber). */
  songId?: string;
  /** Provider-reported failure detail (e.g. a YouTube player error
   * code), so the UI can tell the user the REAL reason instead of
   * guessing — every YouTube error used to be labelled "uploader
   * restricted the embed", including plain timeouts. */
  error?: string;
}) => void;

export interface ActiveTrackInfo {
  songId: string;
  source: MusicSource;
  audioUrl?: string;
  uri?: string;
  youtubeVideoId?: string;
  generation: number;
  status: 'loading' | 'ready' | 'playing' | 'paused' | 'error';
}

import type { PlaybackErrorInfo } from './spotifyConnect';

export type { PlaybackErrorInfo };

export interface IMusicProvider {
  readonly source: MusicSource;
  readonly name: string;

  /**
   * Pre-load/buffer audio for synchronized target start.
   * Resolves ONLY when provider reports loaded status.
   */
  prepare(
    track: UnifiedTrack,
    onStatusUpdate?: StatusCallback,
    timeoutMs?: number
  ): Promise<boolean>;

  /**
   * Start playback on a previously prepared track at positionMs.
   */
  playPrepared(trackId: string, positionMs?: number): Promise<boolean>;

  /**
   * Direct play convenience method (prepares and immediately starts).
   */
  play(
    track: UnifiedTrack,
    positionMs?: number,
    onStatusUpdate?: StatusCallback
  ): Promise<boolean>;

  /**
   * Pause playback.
   */
  pause(): Promise<void>;

  /**
   * Resume playback.
   */
  resume(): Promise<boolean>;

  /**
   * Seek to an exact position in milliseconds. Fully awaited.
   */
  seek(positionMs: number): Promise<void>;

  /**
   * Get current playback position in milliseconds.
   */
  getPosition(): Promise<number>;

  /**
   * Get track duration in milliseconds.
   */
  getDuration(): Promise<number | null>;

  /**
   * Release resources, stop background audio, cleanup listeners.
   */
  unload(): Promise<void>;

  /**
   * Check whether this provider is currently actively loaded.
   */
  isPlayerActive(): boolean;

  /**
   * Check current active track info.
   */
  getActiveTrack(): ActiveTrackInfo | null;

  /**
   * Set playback status callback.
   */
  setStatusCallback(cb: StatusCallback | null): void;

  /**
   * Why the last prepare/play failed, in user-actionable terms
   * (PR #35). prepare()/play() keep their boolean contract for the
   * sync handshake; this is how the UI stops showing one generic
   * "Couldn't Start That Track" for every distinct cause.
   */
  getLastError?(): PlaybackErrorInfo | null;

  /**
   * PR #42: playback-rate nudge for inaudible drift correction.
   * Only native players implement it; returns false when the
   * provider cannot rate-nudge (YouTube WebView, Spotify Connect).
   */
  setRate?(rate: number): boolean;

  /** Lower the volume while guidance is spoken. */
  setDucked?(ducked: boolean): void;

  /** Sound is really coming out (not buffering or interrupted). */
  isRunning?(): boolean;
}
