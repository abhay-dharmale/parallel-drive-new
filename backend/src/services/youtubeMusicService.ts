import redisService from './redisService';

const AUDIUS_BASE_URL = 'https://api.audius.co/v1';
const REQUEST_TIMEOUT_MS = 15_000;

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

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      headers: headers(),
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(`Audius request failed: ${response.status}`);
    }

    return (await response.json()) as T;
  } catch (error) {
    if ((error as Error).name === 'AbortError') {
      throw new Error('Audius request timed out');
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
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
 * Real Audius charts (GET /v1/tracks/trending) — the Audius tab's default
 * content. Previously the tab searched the literal word "trending", which
 * returns songs whose metadata matches the word, not the charts.
 */
export async function getTrendingTracks(limit = 15): Promise<SongResult[]> {
  const cacheKey = 'audius:trending:week:v1';

  const memCached = trendingMemoryCache.get(cacheKey);
  if (memCached && memCached.expiresAt > Date.now()) {
    return attachStreamUrls(memCached.data);
  }

  const cached = await redisService.get(cacheKey);
  if (cached) {
    const data = (typeof cached === 'string' ? JSON.parse(cached) : cached) as SongResult[];
    if (Array.isArray(data) && data.length > 0) {
      trendingMemoryCache.set(cacheKey, { data, expiresAt: Date.now() + MEMORY_CACHE_TTL_MS });
      return attachStreamUrls(data);
    }
  }

  const response = await audiusFetch<AudiusEnvelope<AudiusTrack[]>>('/tracks/trending', {
    limit: String(limit),
    time: 'week',
  });

  const results = (response.data ?? [])
    .filter((track) => track.id && track.duration && track.duration > 0 && isFreeToStream(track))
    .map(mapTrack);

  if (results.length > 0) {
    await redisService.set(cacheKey, JSON.stringify(results), 1800);
    trendingMemoryCache.set(cacheKey, { data: results, expiresAt: Date.now() + MEMORY_CACHE_TTL_MS });
  }

  return attachStreamUrls(results);
}

export async function searchSongs(query: string): Promise<SongResult[]> {
  const safe = query.trim().slice(0, 120);
  if (!safe) return [];

  const lower = safe.toLowerCase();

  // 1. Instant in-memory cache (< 1ms)
  const memCached = searchMemoryCache.get(lower);
  if (memCached && memCached.expiresAt > Date.now()) {
    return attachStreamUrls(memCached.data);
  }

  // 2. Redis distributed cache
  const cacheKey = `audius:search:v3:${lower}`;
  const cached = await redisService.get(cacheKey);
  if (cached) {
    const data = (typeof cached === 'string' ? JSON.parse(cached) : cached) as SongResult[];
    searchMemoryCache.set(lower, { data, expiresAt: Date.now() + MEMORY_CACHE_TTL_MS });
    return attachStreamUrls(data);
  }

  // 3. Fast upstream Audius search (limit: 10 for rapid response and lean payload)
  const response = await audiusFetch<AudiusEnvelope<AudiusTrack[]>>('/tracks/search', {
    query: safe,
    limit: '10',
    sort_method: 'relevant',
  });

  const results = (response.data ?? [])
    .filter(
      (track) =>
        track.id &&
        track.duration &&
        track.duration > 0 &&
        isFreeToStream(track)
    )
    .map(mapTrack);

  // Never cache an empty result: a transient upstream hiccup (or a
  // response variant the free-stream filter zeroes out) used to poison
  // this query for up to 30 minutes, making the app show "no tracks"
  // long after Audius had recovered.
  if (results.length > 0) {
    await redisService.set(cacheKey, JSON.stringify(results), 1800);

    // Store in memory cache
    if (searchMemoryCache.size >= MAX_MEMORY_CACHE_ENTRIES) {
      const oldestKey = searchMemoryCache.keys().next().value;
      if (oldestKey) searchMemoryCache.delete(oldestKey);
    }
    searchMemoryCache.set(lower, { data: results, expiresAt: Date.now() + MEMORY_CACHE_TTL_MS });
  }

  return attachStreamUrls(results);
}

export async function getAudioUrl(trackId: string, forceRefresh = false): Promise<string> {
  if (!/^[a-zA-Z0-9_-]{3,64}$/.test(trackId)) {
    throw new Error('Invalid Audius track ID');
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
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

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
      throw new Error(`Audius stream unavailable: ${response.status}`);
    }

    // Cache for 600s (10 minutes)
    await redisService.set(cacheKey, finalUrl, 600);
    return finalUrl;
  } catch (error) {
    if ((error as Error).name === 'AbortError') {
      throw new Error('Audius stream lookup timed out');
    }
    throw error;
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
    throw new Error('Track is not available for free streaming');
  }

  const info = mapTrack(response.data);
  await redisService.set(cacheKey, JSON.stringify(info), 3600);
  return info;
}
