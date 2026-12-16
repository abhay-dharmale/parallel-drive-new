/**
 * defaultTracks.ts
 *
 * Per-source default (trending/popular) content for the music tabs, plus
 * a direct-to-Audius search fallback.
 *
 * Rules enforced here:
 * - Each source's default list comes from THAT source's own charts —
 *   never another catalog relabelled (the Spotify tab previously showed
 *   iTunes previews and Audius songs as "TOP SPOTIFY TRACKS").
 * - Audius never depends solely on our backend: the public Audius API is
 *   free and keyless, so search/trending/stream all have a direct path
 *   when the backend is slow, stale, or down.
 */

import { Song } from '../../context/AppContext';
import { authFetch } from '../supabaseClient';
import { CircuitBreaker, backoffMs } from '../networkResilience';
import { getStoredSpotifyTokens, spotifyApiFetch } from './spotifyAuthService';
import {
  MusicServiceError,
  classifyHttpError,
  fetchWithTimeoutRetry,
  parseRetryAfterMs,
  readBackendErrorCode,
} from './musicNet';

const AUDIUS_API = 'https://api.audius.co/v1';

type AudiusTrackJson = {
  id: string;
  title?: string;
  user?: { name?: string; handle?: string };
  artwork?: { '150x150'?: string; '480x480'?: string } | null;
  duration?: number;
  is_streamable?: boolean;
  is_stream_gated?: boolean;
  stream_conditions?: Record<string, unknown> | null;
  access?: { stream?: boolean } | null;
};

function mapAudiusTrack(track: AudiusTrackJson): Song | null {
  const freeToStream =
    track.is_streamable === true &&
    track.access?.stream === true &&
    track.is_stream_gated !== true &&
    !track.stream_conditions;
  if (!track.id || !track.duration || track.duration <= 0 || !freeToStream) {
    return null;
  }
  return {
    id: track.id,
    title: track.title ?? 'Unknown Title',
    artist: track.user?.name ?? track.user?.handle ?? 'Unknown Artist',
    thumbnail: track.artwork?.['150x150'] ?? track.artwork?.['480x480'] ?? '',
    duration: track.duration,
    source: 'audius',
  };
}

function mapAudiusList(data: unknown): Song[] {
  const items = (data as { data?: AudiusTrackJson[] })?.data;
  if (!Array.isArray(items)) return [];
  return items.map(mapAudiusTrack).filter((s): s is Song => s !== null);
}

/** Direct Audius search — used when the backend search fails or is empty. */
export async function searchAudiusDirect(query: string): Promise<Song[]> {
  const url = `${AUDIUS_API}/tracks/search?query=${encodeURIComponent(query)}&app_name=ParallelDrive&limit=40&sort_method=relevant`;
  const res = await fetchWithTimeoutRetry(url, {}, { timeoutMs: 6000, retries: 1 });
  if (!res.ok) throw classifyHttpError(res.status);
  return mapAudiusList(await res.json());
}

/**
 * Backend music GET with a latency budget + one retry on transient
 * failure, returning typed errors. authFetch's 30s default used to
 * govern trending loads — a stalled backend meant a half-minute
 * spinner; 7s + retry settles every load, success or typed failure.
 */
// PR #40 circuit breaker: after 3 consecutive transport failures
// the backend is demonstrably unreachable — fail fast for 15s so
// trending/search serve cache/stale instantly instead of each
// paying 7s + retry on a dead link.
const musicBackendBreaker = new CircuitBreaker(3, 15_000);

export async function musicBackendGet(
  path: string,
  opts?: { timeoutMs?: number; signal?: AbortSignal }
): Promise<{ data: any; stale: boolean }> {
  if (musicBackendBreaker.isOpen()) {
    throw new MusicServiceError('network', 'Connection unavailable — showing saved results');
  }
  const timeoutMs = opts?.timeoutMs ?? 7000;
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await authFetch(path, { timeoutMs, signal: opts?.signal });
      if (res.ok) {
        musicBackendBreaker.recordSuccess();
        return {
          data: await res.json(),
          stale: res.headers?.get?.('x-music-cache') === 'stale',
        };
      }
      const code = await readBackendErrorCode(res);
      const retryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after'));
      const classified = classifyHttpError(res.status, code, retryAfterMs);
      // Retry only what a retry can fix, and never a quota/auth answer.
      if (classified.retryable && attempt === 0 && !opts?.signal?.aborted) {
        lastError = classified;
        await new Promise((r) => setTimeout(r, backoffMs(attempt, 400, 2000)));
        continue;
      }
      throw classified;
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') throw err;
      if (err instanceof MusicServiceError) throw err;
      // authFetch timeout / transport failure.
      const msg = (err as Error)?.message || '';
      lastError = new MusicServiceError(
        /timed out/i.test(msg) ? 'timeout' : 'network',
        msg || 'Network request failed'
      );
      if (attempt === 0 && !opts?.signal?.aborted) {
        await new Promise((r) => setTimeout(r, backoffMs(attempt, 400, 2000)));
        continue;
      }
      musicBackendBreaker.recordFailure();
      throw lastError;
    }
  }
  throw lastError ?? new MusicServiceError('unknown', 'Music request failed');
}

export interface TrendingResult {
  songs: Song[];
  /** Backend served its stale copy (quota/upstream unavailable). */
  stale: boolean;
}

/** Audius charts: backend first (cached), direct API as fallback. */
export async function fetchAudiusTrendingResult(): Promise<TrendingResult> {
  try {
    const { data, stale } = await musicBackendGet('/api/music/trending?source=audius');
    if (Array.isArray(data) && data.length > 0) {
      return { songs: data as Song[], stale };
    }
  } catch {
    // fall through to direct — Audius itself may be healthy
  }
  const res = await fetchWithTimeoutRetry(
    `${AUDIUS_API}/tracks/trending?app_name=ParallelDrive&limit=40&time=week`,
    {},
    { timeoutMs: 6000, retries: 1 }
  );
  if (!res.ok) throw classifyHttpError(res.status);
  return { songs: mapAudiusList(await res.json()), stale: false };
}

export async function fetchAudiusTrending(): Promise<Song[]> {
  return (await fetchAudiusTrendingResult()).songs;
}

/**
 * YouTube charts: backend only (the Data API key lives server-side).
 * Solo/waiting sessions are served from the shared server cache —
 * no paired drive required (PR #35). Failures throw typed
 * MusicServiceError so the banner can name quota vs network vs auth.
 */
export async function fetchYouTubeTrendingResult(): Promise<TrendingResult> {
  const { data, stale } = await musicBackendGet('/api/music/trending?source=youtube');
  return { songs: Array.isArray(data) ? (data as Song[]) : [], stale };
}

export async function fetchYouTubeTrending(): Promise<Song[]> {
  return (await fetchYouTubeTrendingResult()).songs;
}

function mapSpotifyTrack(item: any): Song {
  const imgs: any[] = item.album?.images || [];
  const thumb =
    [...imgs].reverse().find((im: any) => (im.width ?? 0) >= 100)?.url ||
    imgs[imgs.length - 1]?.url ||
    '';
  return {
    id: item.id,
    title: item.name,
    artist: item.artists?.map((a: any) => a.name).join(', ') || 'Artist',
    thumbnail: thumb,
    duration: Math.round((item.duration_ms || 0) / 1000),
    source: 'spotify' as const,
    uri: item.uri,
  };
}

export type SpotifyTopResult =
  | { kind: 'ok'; songs: Song[] }
  | { kind: 'not_connected' }
  | { kind: 'needs_reconnect' }
  | { kind: 'forbidden'; spotifyMessage?: string };

/**
 * Spotify default content for a connected account: the user's OWN top
 * tracks. The previous design read Spotify's "Top 50" editorial
 * playlist, but Spotify removed API access to Spotify-owned editorial
 * playlists for Development Mode apps (Nov 2024) — that call 404s for
 * every user of this app, which is why the tab always errored. Top
 * tracks are first-party user data, available in Development Mode; they
 * need the user-top-read scope, so accounts connected before it existed
 * get a distinct needs_reconnect result (one-tap re-consent) instead of
 * an error. The caller must never substitute another catalog here.
 */
export async function fetchSpotifyTopTracks(): Promise<SpotifyTopResult> {
  const tokens = await getStoredSpotifyTokens();
  if (!tokens?.refreshToken) return { kind: 'not_connected' };
  // A stored scope string is a hint, not proof — the API result is
  // the authority, so the call is always attempted when a refresh
  // token exists, and the 403 branch below splits on the hint.
  const scopeKnownMissing = !tokens.scope?.includes('user-top-read');

  // Time-range fallback chain: an account with a thin listening history
  // legitimately gets 200 with ZERO items for one window (a new or
  // light account has no medium_term top tracks at all) — that is an
  // empty result, not a failure. Only empty 200s fall through to the
  // next window; refusals and errors keep their exact meaning below.
  for (const timeRange of ['medium_term', 'long_term', 'short_term'] as const) {
    const res = await spotifyApiFetch(
      `/me/top/tracks?limit=50&time_range=${timeRange}`
    );
    if (!res) return { kind: 'not_connected' };
    if (res.status === 403) {
      if (scopeKnownMissing) {
        // Token genuinely predates the scope: re-consent is the cure.
        return { kind: 'needs_reconnect' };
      }
      // The stored scope SAYS user-top-read is granted, yet Spotify
      // refused: re-consenting cannot change that answer. This is the
      // Development Mode allowlist pattern (account not listed under
      // the app's "Users and Access" in the Spotify dashboard). Report
      // it as its own state instead of looping the Reconnect pill —
      // carrying Spotify's OWN error message, which names the actual
      // reason and ends the guesswork.
      const body = await res.text().catch(() => '');
      let spotifyMessage: string | undefined;
      try {
        spotifyMessage = JSON.parse(body)?.error?.message || undefined;
      } catch {}
      if (!spotifyMessage && body) spotifyMessage = body.slice(0, 200);
      console.warn('[spotify] /me/top/tracks 403 with scope present:', spotifyMessage || body.slice(0, 300));
      return { kind: 'forbidden', spotifyMessage };
    }
    if (!res.ok) throw classifyHttpError(res.status);
    const data = await res.json();
    const items: any[] = data.items || [];
    if (items.length > 0) {
      return { kind: 'ok', songs: items.filter((t: any) => t && t.id).map(mapSpotifyTrack) };
    }
    // Empty 200: try the next time window before concluding the
    // account simply has no top tracks anywhere.
  }
  return { kind: 'ok', songs: [] };
}
