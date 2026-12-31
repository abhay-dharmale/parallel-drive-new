/**
 * audioPlayerService.ts
 *
 * Authoritative audio service gateway for Parallel Drive.
 * Delegates directly to UnifiedMusicService and AudiusProvider, providing
 * 100% backward-compatibility for all existing components and AppContext sync flows.
 */

import { unifiedMusicService } from './music/UnifiedMusicService';
import {
  StatusCallback,
  ActiveTrackInfo,
  UnifiedTrack,
  MusicSource,
} from './music/types';

export type { StatusCallback, ActiveTrackInfo, UnifiedTrack, MusicSource };

export async function configureAudioSession(): Promise<void> {
  return unifiedMusicService.configureAudioSession();
}

export async function getAdaptiveQuality(): Promise<'high' | 'low'> {
  return unifiedMusicService.getAdaptiveQuality();
}

/**
 * Preloads and prepares an audio source in the background without starting playback.
 * Resolves ONLY when native player confirms it is loaded and ready.
 */
export async function prepareAudio(
  songIdOrUrl: string,
  audioUrlOrCb?: string | StatusCallback,
  onStatusUpdate?: StatusCallback
): Promise<boolean> {
  const songId = typeof audioUrlOrCb === 'string' ? songIdOrUrl : songIdOrUrl;
  const audioUrl = typeof audioUrlOrCb === 'string' ? audioUrlOrCb : songIdOrUrl;
  const cb = typeof audioUrlOrCb === 'function' ? audioUrlOrCb : onStatusUpdate;

  if (!songId || !audioUrl) return false;

  const track: UnifiedTrack = {
    id: songId,
    audioUrl,
    source: 'audius',
    title: '',
    artist: '',
    thumbnail: '',
    duration: 0,
  };

  return unifiedMusicService.prepare(track, cb);
}

/**
 * Prepares a unified track from any source (audius, spotify, youtube).
 */
export async function prepareTrack(
  track: UnifiedTrack,
  onStatusUpdate?: StatusCallback,
  timeoutMs?: number
): Promise<boolean> {
  return unifiedMusicService.prepare(track, onStatusUpdate, timeoutMs);
}

/**
 * Plays a unified track from any source (audius, spotify, youtube).
 */
export async function playTrack(
  track: UnifiedTrack,
  positionMs?: number,
  onStatusUpdate?: StatusCallback,
  options?: { immediate?: boolean }
): Promise<boolean> {
  return unifiedMusicService.play(track, positionMs, onStatusUpdate, options);
}

/**
 * Starts playback of an already prepared track at an optional target position.
 */
export async function playPreparedAudio(
  songId: string,
  positionMs?: number
): Promise<boolean> {
  return unifiedMusicService.playPrepared(songId, positionMs);
}

/**
 * Loads and plays an audio track with verified readiness confirmation.
 */
export async function playAudio(
  songIdOrUrl: string,
  audioUrlOrCb?: string | StatusCallback,
  onStatusUpdate?: StatusCallback
): Promise<boolean> {
  const songId = typeof audioUrlOrCb === 'string' ? songIdOrUrl : songIdOrUrl;
  const audioUrl = typeof audioUrlOrCb === 'string' ? audioUrlOrCb : songIdOrUrl;
  const cb = typeof audioUrlOrCb === 'function' ? audioUrlOrCb : onStatusUpdate;

  if (!songId || !audioUrl) return false;

  const track: UnifiedTrack = {
    id: songId,
    audioUrl,
    source: 'audius',
    title: '',
    artist: '',
    thumbnail: '',
    duration: 0,
  };

  return unifiedMusicService.play(track, undefined, cb);
}

export async function pauseAudio(): Promise<void> {
  return unifiedMusicService.pause();
}

/** Changes whenever playback is paused or unloaded (T-141). */
export function getStopEpoch(): number {
  return unifiedMusicService.getStopEpoch();
}

export async function resumeAudio(): Promise<boolean> {
  return unifiedMusicService.resume();
}

export async function seekAudio(positionMs: number): Promise<void> {
  return unifiedMusicService.seek(positionMs);
}

export function setDucked(ducked: boolean): void {
  unifiedMusicService.setDucked(ducked);
}

/** False while the player is buffering or interrupted (a phone call). */
export function isRunning(): boolean {
  return unifiedMusicService.isRunning();
}

export async function getPosition(): Promise<number> {
  return unifiedMusicService.getPosition();
}

export async function getDuration(): Promise<number | null> {
  return unifiedMusicService.getDuration();
}

export async function unloadAudio(): Promise<void> {
  return unifiedMusicService.unload();
}

export function isPlayerActive(): boolean {
  return unifiedMusicService.isPlayerActive();
}

export function getActiveTrack(): ActiveTrackInfo | null {
  return unifiedMusicService.getActiveTrack();
}

export function setStatusCallback(cb: StatusCallback | null): void {
  unifiedMusicService.setStatusCallback(cb);
}

/** Typed reason the last start failed, for actionable UI (PR #35). */
export function getLastPlaybackError() {
  return unifiedMusicService.getLastPlaybackError();
}

/** Pre-warm Spotify Connect while browsing (PR #35). */
export async function warmSpotifyConnect(): Promise<void> {
  return unifiedMusicService.warmSpotifyConnect();
}

/** PR #42: rate nudge for drift correction; false = unsupported. */
export function setRate(rate: number): boolean {
  return unifiedMusicService.setRate(rate);
}
