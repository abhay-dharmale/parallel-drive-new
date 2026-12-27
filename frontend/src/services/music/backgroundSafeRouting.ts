/**
 * backgroundSafeRouting.ts
 *
 * Background-safe playback routing (PR #23).
 *
 * The 2026-12-09 background audit proved why YouTube playback dies
 * when the app is minimised on aggressive OEMs (ColorOS): the
 * WebView's renderer process has no foreground-service protection, so
 * the OS freezes/suspends it — neither our code nor
 * react-native-webview pauses anything. Two playback paths
 * demonstrably survive backgrounding: native Audius (expo-audio under
 * a mediaPlayback foreground service) and true Spotify Connect (the
 * audio plays inside Spotify's own app). This module answers the two
 * questions the migration engine in AppContext asks:
 *
 *   1. getEffectivePlaybackPath() — which path is the loaded track
 *      ACTUALLY playing through right now?
 *   2. resolveBackgroundSafeCandidates() — which safe copies of this
 *      song could this device play instead, best first?
 *
 * Identity rule (load-bearing): every candidate keeps the ORIGINAL
 * song's `id`. The whole sync handshake (music_ready, music_start_at,
 * ticks, provider status callbacks) keys off that id, so a safe copy
 * is the same song as far as the protocol is concerned — only its
 * routing fields (source / uri / audioUrl / youtubeVideoId) differ.
 * A side effect to know about: AudiusProvider builds a canonical
 * stream URL from the track id when a pre-resolved URL fails. With a
 * foreign-namespace id (a YouTube video id, a Spotify track id) that
 * URL simply 404s — it can fail a prepare, it can never load a
 * different song, because those id namespaces cannot collide with
 * Audius track ids.
 */

import { authFetch } from '../supabaseClient';
import * as audioService from '../audioPlayerService';
import { MusicSource, UnifiedTrack } from './types';
import {
  getStoredSpotifyTokens,
  getValidSpotifyAccessToken,
  isSpotifyConnected,
  spotifyApiFetch,
} from './spotifyAuthService';
import { isValidSpotifyTrackUri, sanitizeThumbnailUrl, spotifyTrackUriFromId } from './validation';
import { selectConnectDevice } from './spotifyConnect';
import { matchRecording } from './recordingMatch';

export type PlaybackPath = 'youtube-webview' | 'spotify-connect' | 'audius-native';
export type SafePlaybackPath = Exclude<PlaybackPath, 'youtube-webview'>;

export interface SafeTrackCandidate {
  track: UnifiedTrack;
  path: SafePlaybackPath;
  /** Short provider name for the player UI ("Spotify Connect", "Audius"). */
  label: string;
}

/** Structural minimum of AppContext's Song that routing needs. */
export interface SafeRoutingSong {
  id: string;
  title: string;
  artist: string;
  thumbnail?: string;
  duration?: number;
  source?: MusicSource;
  uri?: string;
  youtubeVideoId?: string;
  audioUrl?: string;
}

/**
 * The path the loaded track is really playing through. Reads the
 * ACTIVE provider's confirmed track: UnifiedMusicService routes a
 * Spotify pick with a resolved video id to the YouTube provider, so
 * "source" here is the playing instance's provider, not the pick's
 * catalogue. SpotifyProvider in stream mode delegates to the Audius
 * provider and reports source 'audius' — correctly safe (native).
 */
export function getEffectivePlaybackPath(): PlaybackPath | null {
  const active = audioService.getActiveTrack();
  if (!active) return null;
  if (active.source === 'youtube') return 'youtube-webview';
  if (active.source === 'spotify') return 'spotify-connect';
  return 'audius-native';
}

export function isSpotifyPick(song: SafeRoutingSong): boolean {
  return (
    song.source === 'spotify' ||
    !!song.uri ||
    song.id.startsWith('spotify:track:')
  );
}

function spotifyUriFor(song: SafeRoutingSong): string | null {
  // R2-2: never hand Connect an unvalidated partner URI.
  if (isValidSpotifyTrackUri(song.uri)) return song.uri;
  if (isValidSpotifyTrackUri(song.id)) return song.id;
  return spotifyTrackUriFromId(song.id) ?? null;
}

/**
 * Connect candidacy, checked WITHOUT preparing anything (a prepare
 * would unload the currently playing fragile track — resolution must
 * stay non-destructive until the caller commits to a candidate).
 * Mirrors the gates SpotifyProvider.prepare() applies for its
 * Connect mode: connected account, a valid token, a tier that is not
 * known-free (Connect playback 403s for free accounts), and at least
 * one Connect device present. prepare() re-verifies all of it, so a
 * stale pass here only costs a failed prepare and a fall-through to
 * the next candidate.
 */
async function resolveConnectCandidate(
  song: SafeRoutingSong
): Promise<SafeTrackCandidate | null> {
  try {
    if (!(await isSpotifyConnected())) return null;
    const token = await getValidSpotifyAccessToken();
    if (!token) return null;
    const stored = await getStoredSpotifyTokens();
    if (stored?.product === 'free' || stored?.product === 'open') return null;

    const devicesRes = await spotifyApiFetch('/me/player/devices');
    if (!devicesRes || !devicesRes.ok) return null;
    const data = await devicesRes.json().catch(() => null);
    const devices: any[] = Array.isArray(data?.devices) ? data.devices : [];
    // Candidacy mirrors prepare() (PR #35): an active device, or the
    // user's own inactive phone/tablet that prepare() will wake via
    // transfer. Inactive speakers/TVs/computers never qualify
    // (R2-2) — selectConnectDevice enforces exactly that.
    if (!selectConnectDevice(devices).ok) return null;
    const uri = spotifyUriFor(song);
    if (!uri) return null;

    return {
      path: 'spotify-connect',
      label: 'Spotify Connect',
      track: {
        id: song.id,
        title: song.title || '',
        artist: song.artist || '',
        thumbnail: sanitizeThumbnailUrl(song.thumbnail),
        duration: song.duration || 0,
        source: 'spotify',
        uri,
        // Deliberately NO audioUrl and NO youtubeVideoId: those are
        // what route a Spotify track onto the in-app stream / the
        // YouTube WebView. Their absence is the "force Connect" input
        // — SpotifyProvider.prepare() then takes its Connect mode.
      },
    };
  } catch {
    return null;
  }
}

// Only accept an Audius match whose duration is within this many seconds
// of the original — a same-length match is almost certainly the same
// recording; a wild mismatch is a cover, a sped-up edit, or a live
// version that would desync the two cars.
const DURATION_MATCH_WINDOW_SECS = 10;

async function resolveAudiusCandidate(
  song: SafeRoutingSong
): Promise<SafeTrackCandidate | null> {
  try {
    // Same query hygiene as the selector (MusicTab): drop
    // parenthetical suffixes and featured-artist tails so the search
    // sees the canonical title + primary artist.
    const cleanTitle = (song.title || '').replace(/\([^)]*\)/g, '').trim();
    const primaryArtist = (song.artist || '')
      .split(/[,&]|feat\.?/i)[0]
      .trim();
    const query = `${cleanTitle} ${primaryArtist}`.trim();
    if (!query) return null;

    const searchResp = await authFetch(
      `/api/music/search?q=${encodeURIComponent(query)}&source=audius`,
      { timeoutMs: 8000 }
    ).catch(() => null);
    if (!searchResp || !searchResp.ok) return null;
    const results = await searchResp.json().catch(() => null);
    if (!Array.isArray(results) || results.length === 0) return null;

    let match: any = null;
    let bestDelta = Infinity;
    for (const candidate of results) {
      if (!candidate?.id) continue;
      const strength = matchRecording(song, candidate, {
        windowSecs: DURATION_MATCH_WINDOW_SECS,
      });
      if (strength !== 'verified') continue;
      const delta =
        song.duration && candidate.duration
          ? Math.abs(candidate.duration - song.duration)
          : DURATION_MATCH_WINDOW_SECS;
      if (delta < bestDelta) {
        bestDelta = delta;
        match = candidate;
      }
    }
    if (!match?.id) return null;

    // Resolve the stream URL the same way the existing flows do
    // (backend /api/music/play), with the canonical Audius stream URL
    // of the MATCHED track as the fallback.
    let audioUrl = '';
    try {
      const playResp = await authFetch(
        `/api/music/play/${encodeURIComponent(match.id)}`,
        { timeoutMs: 8000 }
      ).catch(() => null);
      if (playResp && playResp.ok) {
        const playData = await playResp.json().catch(() => null);
        if (playData?.audioUrl) audioUrl = playData.audioUrl;
      }
    } catch {}
    if (!audioUrl) {
      audioUrl = `https://api.audius.co/v1/tracks/${encodeURIComponent(
        match.id
      )}/stream?app_name=ParallelDrive`;
    }

    return {
      path: 'audius-native',
      label: 'Audius',
      track: {
        // Identity stays the pick's id (see the header note); the
        // stream belongs to the matched Audius track.
        id: song.id,
        title: song.title || '',
        artist: song.artist || '',
        thumbnail: sanitizeThumbnailUrl(song.thumbnail),
        duration: match.duration || song.duration || 0,
        source: 'audius',
        audioUrl,
      },
    };
  } catch {
    return null;
  }
}

/**
 * Ordered safe copies for a song, best first. Spotify picks try
 * Connect before Audius (it is the same catalogue and recording —
 * an exact match by construction); YouTube picks can only fall back
 * to an Audius match. An empty list means this device has no safe
 * path for the song. Resolution performs network reads only — it
 * never touches the player.
 */
export async function resolveBackgroundSafeCandidates(
  song: SafeRoutingSong
): Promise<SafeTrackCandidate[]> {
  // Resolve in parallel, keep preference order: migration happens
  // while a song is playing in the background, so serial resolution
  // was audible gap. Neither resolver touches the player.
  const [connect, audius] = await Promise.all([
    isSpotifyPick(song) ? resolveConnectCandidate(song) : Promise.resolve(null),
    resolveAudiusCandidate(song),
  ]);
  const candidates: SafeTrackCandidate[] = [];
  if (connect) candidates.push(connect);
  if (audius) candidates.push(audius);
  return candidates;
}
