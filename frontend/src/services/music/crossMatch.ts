/**
 * crossMatch.ts — resolve a Spotify pick to a playable in-app stream
 * (PR #35). Pure orchestration with injected searchers.
 *
 * Before: the selector ran Audius search → Audius play-resolution →
 * YouTube search strictly in series (up to three 8s backend
 * round-trips, all doomed by the old paired-drive gate in a solo
 * session) before prepare() was even attempted. Now:
 *
 * - Audius and YouTube searches race in parallel.
 * - Audius (native, background-safe) is preferred, but only within a
 *   short grace window after a YouTube hit lands — a slow Audius
 *   search must not hold a ready YouTube match hostage.
 * - The Audius search payload already carries a pre-resolved stream
 *   URL (backend attachStreamUrls); the extra /play round-trip is
 *   gone, with the canonical stream URL of the MATCHED track as
 *   fallback (never built from the Spotify id — that namespace
 *   collision could load a stranger's track).
 * - A hit must be the same recording (recordingMatch.ts); a cover or
 *   remix is refused rather than played out of sync.
 * - Results cache by normalised title+artist+version+length: re-tapping a track, or
 *   the partner resolving the same pick, is instant. Stream URLs
 *   expire (~10 min), so Audius entries cache for 8 minutes; YouTube
 *   ids are stable and cache for the session (bounded).
 */

import { matchRecording, RecordingInfo, versionWords } from './recordingMatch';

export interface CrossMatchCandidate {
  id: string;
  title?: string;
  artist?: string;
  duration?: number;
  audioUrl?: string;
  youtubeVideoId?: string;
}

export interface CrossMatchResult {
  kind: 'audius' | 'youtube';
  /** Audius: https stream URL (host-validated by the provider). */
  audioUrl?: string;
  /** YouTube: strict 11-char video id (validated by caller/provider). */
  youtubeVideoId?: string;
  matchedDurationSec?: number;
}

export interface CrossMatchSearchers {
  searchAudius: (query: string) => Promise<CrossMatchCandidate[]>;
  searchYouTube: (query: string) => Promise<CrossMatchCandidate[]>;
}

const AUDIUS_CACHE_TTL_MS = 8 * 60 * 1000;
const YOUTUBE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 80;
/** How long a ready YouTube match waits for a possibly-better Audius one. */
export const AUDIUS_GRACE_MS = 600;

interface CacheEntry {
  result: CrossMatchResult;
  expiresAt: number;
}
const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<CrossMatchResult | null>>();

export function crossMatchQuery(title: string, artist: string): string {
  const cleanTitle = (title || '').replace(/\([^)]*\)/g, '').trim();
  const primaryArtist = (artist || '').split(/[,&]|feat\.?/i)[0].trim();
  const query = `${cleanTitle} ${primaryArtist}`.trim();
  // A live or remix pick must be searched for as one.
  const missing = versionWords(title).filter((v) => !versionWords(cleanTitle).includes(v));
  return query ? [query, ...missing].join(' ') : '';
}

function cacheKey(query: string): string {
  return query.toLowerCase().replace(/\s+/g, ' ');
}

export function clearCrossMatchCache(): void {
  cache.clear();
  inFlight.clear();
}

// Audius uploads carry the master's length; YouTube videos often add
// an intro or outro.
const AUDIUS_WINDOW_SECS = 10;
const YOUTUBE_WINDOW_SECS = 25;

function audiusResult(
  song: RecordingInfo,
  candidates: CrossMatchCandidate[]
): CrossMatchResult | null {
  const match = (candidates || []).find(
    (c) => c && c.id && matchRecording(song, c, { windowSecs: AUDIUS_WINDOW_SECS }) === 'verified'
  );
  if (!match) return null;
  const audioUrl =
    typeof match.audioUrl === 'string' && match.audioUrl.startsWith('https://')
      ? match.audioUrl
      : `https://api.audius.co/v1/tracks/${encodeURIComponent(match.id)}/stream?app_name=ParallelDrive`;
  return { kind: 'audius', audioUrl, matchedDurationSec: match.duration };
}

function youtubeResult(
  song: RecordingInfo,
  candidates: CrossMatchCandidate[]
): CrossMatchResult | null {
  const usable = (candidates || []).filter((c) => c && (c.youtubeVideoId || c.id));
  const strength = (c: CrossMatchCandidate) =>
    matchRecording(song, c, { windowSecs: YOUTUBE_WINDOW_SECS });
  // Label channels often leave the singer out of the title, so a title
  // match alone is accepted when nothing better was found.
  const match =
    usable.find((c) => strength(c) === 'verified') ??
    usable.find((c) => strength(c) === 'title-only');
  if (!match) return null;
  return {
    kind: 'youtube',
    youtubeVideoId: match.youtubeVideoId || match.id,
    matchedDurationSec: match.duration,
  };
}

export async function resolveCrossMatch(
  title: string,
  artist: string,
  searchers: CrossMatchSearchers,
  opts?: { graceMs?: number; now?: () => number; durationSec?: number }
): Promise<CrossMatchResult | null> {
  const query = crossMatchQuery(title, artist);
  if (!query) return null;
  const song: RecordingInfo = { title, artist, duration: opts?.durationSec };
  const key = cacheKey(`${query}|${Math.round(opts?.durationSec || 0)}`);
  const now = opts?.now ?? Date.now;

  const hit = cache.get(key);
  if (hit && now() < hit.expiresAt) return hit.result;
  if (hit) cache.delete(key);

  const pending = inFlight.get(key);
  if (pending) return pending;

  const work = (async (): Promise<CrossMatchResult | null> => {
    const audiusPromise = searchers
      .searchAudius(query)
      .then((hits) => audiusResult(song, hits))
      .catch(() => null);
    const youtubePromise = searchers
      .searchYouTube(query)
      .then((hits) => youtubeResult(song, hits))
      .catch(() => null);

    // Race with preference: whichever lands first wins UNLESS it is
    // YouTube and Audius is still plausibly coming (grace window).
    const first = await Promise.race([
      audiusPromise.then((r) => ({ kind: 'audius' as const, r })),
      youtubePromise.then((r) => ({ kind: 'youtube' as const, r })),
    ]);

    let result: CrossMatchResult | null = null;
    if (first.kind === 'audius' && first.r) {
      result = first.r;
    } else if (first.kind === 'youtube' && first.r) {
      const grace = opts?.graceMs ?? AUDIUS_GRACE_MS;
      const audius = await Promise.race([
        audiusPromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), grace)),
      ]);
      result = audius ?? first.r;
    } else {
      // First to settle was empty/failed: take the other, whatever it is.
      const [audius, youtube] = await Promise.all([audiusPromise, youtubePromise]);
      result = audius ?? youtube;
    }

    if (result) {
      if (cache.size >= MAX_CACHE_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest) cache.delete(oldest);
      }
      cache.set(key, {
        result,
        expiresAt:
          now() + (result.kind === 'audius' ? AUDIUS_CACHE_TTL_MS : YOUTUBE_CACHE_TTL_MS),
      });
    }
    return result;
  })();

  inFlight.set(key, work);
  try {
    return await work;
  } finally {
    inFlight.delete(key);
  }
}

/**
 * Backend-backed searchers (shared server cache + quota layers).
 * Kept here so MusicTab and AppContext resolve identically.
 */
export function backendCrossMatchSearchers(): CrossMatchSearchers {
  // Lazy require: defaultTracks imports the Song type from
  // AppContext, and AppContext imports this module — a static import
  // would close a runtime cycle.
  const { musicBackendGet } = require('./defaultTracks') as typeof import('./defaultTracks');
  const search = (source: 'audius' | 'youtube') => async (q: string) => {
    const { data } = await musicBackendGet(
      `/api/music/search?q=${encodeURIComponent(q)}&source=${source}`,
      { timeoutMs: 6000 }
    );
    return Array.isArray(data) ? data : [];
  };
  return { searchAudius: search('audius'), searchYouTube: search('youtube') };
}
