import redisService from './redisService';
import { MusicUpstreamError } from './musicUpstreamError';

const AUDIUS_BASE_URL = 'https://api.audius.co/v1';
// PR #35: was a flat 15s for every call — one slow Audius response
// held the whole trending/search list (and the tap that needed it)
// hostage. Lists get 6s + one retry (Audius is free/keyless, a retry
// costs no quota); stream resolution gets 8s.
const LIST_TIMEOUT_MS = 6_000;
const STREAM_TIMEOUT_MS = 8_000;

export interface SongResult {
  id: string;
  title: string;
  artist: string;
  thumbnail: string;
  duration: number;
  source: 'audius';
  /**
   * Pre-resolved final content-node stream URL. Attached at response
   * time (never baked into the list caches — the URLs live ~10 min):
   * the phone's native player otherwise has to follow the
   * api.audius.co → 302 → content-node redirect chain itself on every
   * tap, which cost ~1.5–2.5s of the tap-to-sound time.
   */
  audioUrl?: string;
}

/**
 * Resolve the final stream URL for every result, in parallel, and
 * return enriched copies. Resolution is a Redis hit (~ms) for warm
 * tracks and ~150ms (manual-redirect trick) for cold ones; failures
 * simply omit the field and the client falls back to the canonical
 * redirect URL.
 */
async function attachStreamUrls(results: SongResult[]): Promise<SongResult[]> {
  if (results.length === 0) return results;
  // Per-URL deadline: a resolution is a Redis hit (~ms) or one manual-
  // redirect fetch (~150ms), but getAudioUrl's own timeout is the
  // shared 15s — one dead track could previously hold the WHOLE list
  // response for ~15s. At 700ms the URL is simply omitted (the client
  // falls back to the canonical redirect URL, and the still-running
  // resolution populates the cache for the next request).
  const urls = await Promise.all(
    results.map((t) =>
      Promise.race<string | null>([
        getAudioUrl(t.id).catch(() => null),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 700)),
      ])
    )
  );
  return results.map((t, i) => (urls[i] ? { ...t, audioUrl: urls[i] as string } : t));
}

function headers(): Record<string, string> {
  const key = process.env.AUDIUS_API_KEY;
  return key ? { 'X-API-Key': key } : {};
}

async function audiusFetch<T>(path: string, params?: Record<string, string>): Promise<T> {
  const url = new URL(`${AUDIUS_BASE_URL}${path}`);
  url.searchParams.set('app_name', 'ParallelDrive');
  Object.entries(params ?? {}).forEach(([key, value]) => url.searchParams.set(key, value));

  let lastError: MusicUpstreamError | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LIST_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        headers: headers(),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new MusicUpstreamError(
          response.status === 429 ? 'UPSTREAM_UNAVAILABLE' : 'UPSTREAM_UNAVAILABLE',
          `Audius request failed: ${response.status}`,
          { retryable: response.status >= 500 || response.status === 429 }
        );
      }
      return (await response.json()) as T;
    } catch (error) {
      lastError =
        error instanceof MusicUpstreamError
          ? error
          : (error as Error).name === 'AbortError'
            ? new MusicUpstreamError('UPSTREAM_TIMEOUT', 'Audius request timed out')
            : new MusicUpstreamError(
                'UPSTREAM_NETWORK',
                `Audius unreachable: ${(error as Error).message}`
              );
      if (!lastError.retryable || attempt === 1) throw lastError;
      await new Promise((r) => setTimeout(r, 300));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError ?? new MusicUpstreamError('UPSTREAM_UNAVAILABLE', 'Audius unavailable');
}

// ─── Stale fallback + singleflight (PR #35) ──────────────────────
// A stale chart/search result beats an error banner; concurrent
// identical misses share one upstream call.
const staleListCache = new Map<string, SongResult[]>();
const listInFlight = new Map<string, Promise<AudiusListResult>>();

export interface AudiusListResult {
  results: SongResult[];
  stale: boolean;
}

function singleflightList(
  key: string,
  work: () => Promise<AudiusListResult>
): Promise<AudiusListResult> {
  const pending = listInFlight.get(key);
  if (pending) return pending;
  const promise = work().finally(() => listInFlight.delete(key));
  listInFlight.set(key, promise);
  return promise;
}

async function readStaleList(cacheKey: string): Promise<SongResult[] | null> {
  const mem = staleListCache.get(cacheKey);
  if (mem && mem.length > 0) return mem;
  try {
    const cached = await redisService.get(`${cacheKey}:stale`);
    if (cached) {
      const data = (typeof cached === 'string' ? JSON.parse(cached) : cached) as SongResult[];
      if (Array.isArray(data) && data.length > 0) {
        staleListCache.set(cacheKey, data);
        return data;
      }
    }
  } catch {}
  return null;
}

function rememberStale(cacheKey: string, data: SongResult[]): void {
  staleListCache.set(cacheKey, data);
  redisService
    .set(`${cacheKey}:stale`, JSON.stringify(data), 24 * 60 * 60)
    .catch(() => {});
}

type AudiusTrack = {
  id: string;
  title?: string;
  user?: { name?: string; handle?: string };
  artwork?: { '150x150'?: string; '480x480'?: string; '1000x1000'?: string } | null;
  duration?: number;
  is_streamable?: boolean;
  is_stream_gated?: boolean;
  stream_conditions?: Record<string, unknown> | null;
  access?: { stream?: boolean } | null;
};

type AudiusEnvelope<T> = { data: T };

function isFreeToStream(track: AudiusTrack): boolean {
  // Only expose tracks that Audius marks as streamable and that are not
  // behind a purchase/token/access gate. This prevents the UI from offering
  // tracks that will fail later because they require payment or gated access.
  return (
    track.is_streamable === true &&
    track.access?.stream === true &&
    track.is_stream_gated !== true &&
    !track.stream_conditions
  );
}

function mapTrack(track: AudiusTrack): SongResult {
  return {
    id: track.id,
    title: track.title ?? 'Unknown Title',
    artist: track.user?.name ?? track.user?.handle ?? 'Unknown Artist',
    thumbnail:
      // 480 first: device testing caught a track whose 150x150 file
      // was dead on its content node while the larger sizes existed —
      // the smallest size is the one most likely to be a stale
      // rendition, and 480 downscales cleanly into both the list rows
      // and the hero card.
      track.artwork?.['480x480'] ??
      track.artwork?.['1000x1000'] ??
      track.artwork?.['150x150'] ??
      '',
    duration: track.duration ?? 0,
    source: 'audius',
  };
}

interface SearchMemoryCacheEntry {
  data: SongResult[];
  expiresAt: number;
}
const searchMemoryCache = new Map<string, SearchMemoryCacheEntry>();
const MEMORY_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const MAX_MEMORY_CACHE_ENTRIES = 120;

const trendingMemoryCache = new Map<string, SearchMemoryCacheEntry>();

/**
 * Real Audius charts (GET /v1/tracks/trending) — the Audius tab's
 * default content, shared across all users via cache. Stale chart
 * is served when Audius is unreachable instead of an error.
 */
export async function getTrendingTracksResult(limit = 40): Promise<AudiusListResult> {
  const cacheKey = 'audius:trending:week:v2';

  const memCached = trendingMemoryCache.get(cacheKey);
  if (memCached && memCached.expiresAt > Date.now()) {
    return { results: await attachStreamUrls(memCached.data), stale: false };
  }

  const cached = await redisService.get(cacheKey);
  if (cached) {
    const data = (typeof cached === 'string' ? JSON.parse(cached) : cached) as SongResult[];
    if (Array.isArray(data) && data.length > 0) {
      trendingMemoryCache.set(cacheKey, { data, expiresAt: Date.now() + MEMORY_CACHE_TTL_MS });
      staleListCache.set(cacheKey, data);
      return { results: await attachStreamUrls(data), stale: false };
    }
  }

  return singleflightList(cacheKey, async () => {
    try {
      const response = await audiusFetch<AudiusEnvelope<AudiusTrack[]>>('/tracks/trending', {
        limit: String(limit),
        time: 'week',
      });
      const results = (response.data ?? [])
        .filter((track) => track.id && track.duration && track.duration > 0 && isFreeToStream(track))
        .map(mapTrack);
      if (results.length > 0) {
        redisService.set(cacheKey, JSON.stringify(results), 1800).catch(() => {});
        trendingMemoryCache.set(cacheKey, { data: results, expiresAt: Date.now() + MEMORY_CACHE_TTL_MS });
        rememberStale(cacheKey, results);
      }
      return { results: await attachStreamUrls(results), stale: false };
    } catch (err) {
      const stale = await readStaleList(cacheKey);
      if (stale) return { results: await attachStreamUrls(stale), stale: true };
      throw err;
    }
  });
}

export async function getTrendingTracks(limit = 40): Promise<SongResult[]> {
  return (await getTrendingTracksResult(limit)).results;
}

export async function searchSongsResult(query: string): Promise<AudiusListResult> {
  const safe = query.trim().slice(0, 120);
  if (!safe) return { results: [], stale: false };

  const lower = safe.toLowerCase().replace(/\s+/g, ' ');
  const cacheKey = `audius:search:v4:${lower}`;

  const memCached = searchMemoryCache.get(lower);
  if (memCached && memCached.expiresAt > Date.now()) {
    return { results: await attachStreamUrls(memCached.data), stale: false };
  }

  const cached = await redisService.get(cacheKey);
  if (cached) {
    const data = (typeof cached === 'string' ? JSON.parse(cached) : cached) as SongResult[];
    if (Array.isArray(data) && data.length > 0) {
      searchMemoryCache.set(lower, { data, expiresAt: Date.now() + MEMORY_CACHE_TTL_MS });
      staleListCache.set(cacheKey, data);
      return { results: await attachStreamUrls(data), stale: false };
    }
  }

  return singleflightList(cacheKey, async () => {
    try {
      const response = await audiusFetch<AudiusEnvelope<AudiusTrack[]>>('/tracks/search', {
        query: safe,
        limit: '40',
        sort_method: 'relevant',
      });
      const results = (response.data ?? [])
        .filter(
          (track) =>
            track.id && track.duration && track.duration > 0 && isFreeToStream(track)
        )
        .map(mapTrack);
      // Never cache an empty result: a transient upstream hiccup
      // used to poison this query for up to 30 minutes.
      if (results.length > 0) {
        redisService.set(cacheKey, JSON.stringify(results), 1800).catch(() => {});
        if (searchMemoryCache.size >= MAX_MEMORY_CACHE_ENTRIES) {
          const oldestKey = searchMemoryCache.keys().next().value;
          if (oldestKey) searchMemoryCache.delete(oldestKey);
        }
        searchMemoryCache.set(lower, { data: results, expiresAt: Date.now() + MEMORY_CACHE_TTL_MS });
        rememberStale(cacheKey, results);
      }
      return { results: await attachStreamUrls(results), stale: false };
    } catch (err) {
      const stale = await readStaleList(cacheKey);
      if (stale) return { results: await attachStreamUrls(stale), stale: true };
      throw err;
    }
  });
}

export async function searchSongs(query: string): Promise<SongResult[]> {
  return (await searchSongsResult(query)).results;
}

const audioUrlInFlight = new Map<string, Promise<string>>();

export async function getAudioUrl(trackId: string, forceRefresh = false): Promise<string> {
  // Singleflight: trending attach + a tap on the same track used to
  // resolve the same stream URL twice concurrently.
  if (!forceRefresh) {
    const pending = audioUrlInFlight.get(trackId);
    if (pending) return pending;
    const promise = resolveAudioUrl(trackId, false).finally(() =>
      audioUrlInFlight.delete(trackId)
    );
    audioUrlInFlight.set(trackId, promise);
    return promise;
  }
  return resolveAudioUrl(trackId, true);
}

async function resolveAudioUrl(trackId: string, forceRefresh: boolean): Promise<string> {
  if (!/^[a-zA-Z0-9_-]{3,64}$/.test(trackId)) {
    throw new MusicUpstreamError('UPSTREAM_UNAVAILABLE', 'Invalid Audius track ID', { retryable: false, httpStatus: 400 });
  }

  const cacheKey = `audius:stream:${trackId}`;
  if (!forceRefresh) {
    const cached = await redisService.get(cacheKey);
    if (cached) return cached;
  }

  // The stream endpoint redirects (302) to an Audius content node.
  // Using redirect: 'manual' grabs the Location header in ~150ms without waiting for chunked audio downloads.
  const url = new URL(`${AUDIUS_BASE_URL}/tracks/${trackId}/stream`);
  url.searchParams.set('app_name', 'ParallelDrive');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), STREAM_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: headers(),
      redirect: 'manual',
      signal: controller.signal,
    });

    let finalUrl = response.headers.get('location');
    if (!finalUrl && response.ok && response.url) {
      finalUrl = response.url;
    }

    // Fallback if manual redirect didn't yield location
    if (!finalUrl) {
      const followResponse = await fetch(url, {
        method: 'GET',
        headers: { ...headers(), Range: 'bytes=0-1' },
        redirect: 'follow',
        signal: controller.signal,
      });
      finalUrl = followResponse.url;
      await followResponse.body?.cancel();
    }

    if (!finalUrl) {
      throw new MusicUpstreamError(
        'UPSTREAM_UNAVAILABLE',
        `Audius stream unavailable: ${response.status}`,
        { retryable: response.status >= 500 }
      );
    }

    // Cache for 600s (10 minutes)
    await redisService.set(cacheKey, finalUrl, 600);
    return finalUrl;
  } catch (error) {
    if (error instanceof MusicUpstreamError) throw error;
    if ((error as Error).name === 'AbortError') {
      throw new MusicUpstreamError('UPSTREAM_TIMEOUT', 'Audius stream lookup timed out');
    }
    throw new MusicUpstreamError(
      'UPSTREAM_NETWORK',
      `Audius stream unreachable: ${(error as Error).message}`
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function invalidateAudioUrl(trackId: string): Promise<void> {
  const cacheKey = `audius:stream:${trackId}`;
  await redisService.del(cacheKey);
}

export async function getTrackInfo(trackId: string): Promise<SongResult> {
  const cacheKey = `audius:track:v2:${trackId}`;
  const cached = await redisService.get(cacheKey);
  if (cached) return (typeof cached === 'string' ? JSON.parse(cached) : cached) as SongResult;

  const response = await audiusFetch<AudiusEnvelope<AudiusTrack>>(`/tracks/${trackId}`);
  if (!isFreeToStream(response.data)) {
    throw new MusicUpstreamError('UPSTREAM_UNAVAILABLE', 'Track is not available for free streaming', { retryable: false });
  }

  const info = mapTrack(response.data);
  await redisService.set(cacheKey, JSON.stringify(info), 3600);
  return info;
}
