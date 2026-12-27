/**
 * youtubeSearchService.ts
 *
 * YouTube Music search + charts with quota-safe caching (PR #35).
 *
 * Browsing (trending/search) is available to any authenticated user,
 * solo or paired — the old active-paired-drive gate made YouTube
 * trending fail for every waiting/solo session. Quota safety now
 * comes from the layers that actually bound spend, in order:
 *
 * 1. Shared caches: trending is one chart for everyone (memory 30m /
 *    Redis 6h fresh, stale copy kept 7d); search results cache by
 *    normalised query (memory 30m / Redis 24h, stale 7d). A cache
 *    hit costs zero quota and is served to solo and paired alike.
 * 2. Singleflight: concurrent identical misses coalesce into ONE
 *    upstream call instead of N.
 * 3. Per-user daily cap on UNCACHED searches (default 25/day) —
 *    cached searches never count against it.
 * 4. Global daily budget reserve before every upstream call
 *    (search.list = 100 units, trending videos.list = 1).
 * 5. Route-level per-user + per-IP rate limiters.
 *
 * Failures are typed (MusicUpstreamError) and stale cache is served
 * in preference to an error: quota exhaustion at 9pm should show
 * this morning's chart, not a red banner.
 */

import redisService from './redisService';
import {
  MusicUpstreamError,
  classifyYouTubeApiError,
} from './musicUpstreamError';

export interface YouTubeSongResult {
  id: string;
  title: string;
  artist: string;
  thumbnail: string;
  duration: number;
  source: 'youtube';
  youtubeVideoId: string;
}

export interface YouTubeListResult {
  results: YouTubeSongResult[];
  /** Served from the stale copy because fresh fetch was unavailable. */
  stale: boolean;
}

interface MemoryCacheEntry {
  data: YouTubeSongResult[];
  expiresAt: number;
}

const memoryCache = new Map<string, MemoryCacheEntry>();
const staleMemoryCache = new Map<string, YouTubeSongResult[]>();
const inFlight = new Map<string, Promise<YouTubeListResult>>();
const MEMORY_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const TRENDING_REDIS_TTL_SECS = 6 * 60 * 60; // charts move slowly
const SEARCH_REDIS_TTL_SECS = 24 * 60 * 60;
const STALE_REDIS_TTL_SECS = 7 * 24 * 60 * 60;
const MAX_MEMORY_CACHE_ENTRIES = 200;
const UPSTREAM_TIMEOUT_MS = 6000;

// ─── Global daily quota budget ───────────────────────────────────
// search.list costs 100 units against a ~10,000/day project quota;
// unique queries always cache-miss, so per-user limits alone cannot
// protect the day. Every uncached upstream call first reserves its
// unit cost against a global daily budget (Redis counter, memory
// fallback). Budget is env-tunable for projects with a raised quota;
// default leaves headroom under 10k.
const YOUTUBE_SEARCH_COST_UNITS = 100;
const YOUTUBE_TRENDING_COST_UNITS = 1;

function dailyQuotaBudget(): number {
  const fromEnv = Number(process.env.YOUTUBE_DAILY_QUOTA_BUDGET);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : 8000;
}

function userDailySearchCap(): number {
  const fromEnv = Number(process.env.YOUTUBE_USER_DAILY_SEARCH_CAP);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : 25;
}

/** Google quota resets at midnight Pacific; key counters by that day. */
function quotaDayKey(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

async function reserveYouTubeQuota(costUnits: number): Promise<boolean> {
  const used = await redisService.incrementBy(
    `pd:music:yt:quota:${quotaDayKey()}`,
    costUnits,
    36 * 60 * 60
  );
  if (used > dailyQuotaBudget()) {
    console.warn(
      `[youtubeQuota] daily budget exhausted (${used}/${dailyQuotaBudget()} units); serving stale/Audius-only`
    );
    return false;
  }
  return true;
}

/**
 * Per-user cap on uncached searches. Anonymous accounts are free to
 * mint, so this alone cannot bound total spend — that is the global
 * budget's job — but it stops one account (or one runaway client
 * retry loop) from eating the shared budget for everyone.
 */
async function reserveUserSearch(userId?: string): Promise<boolean> {
  if (!userId) return true;
  const used = await redisService.incrementBy(
    `pd:music:yt:search:user:${userId}:${quotaDayKey()}`,
    1,
    36 * 60 * 60
  );
  return used <= userDailySearchCap();
}

function pruneMemoryCache(): void {
  const now = Date.now();
  for (const [k, v] of memoryCache.entries()) {
    if (now >= v.expiresAt) memoryCache.delete(k);
  }
  while (memoryCache.size > MAX_MEMORY_CACHE_ENTRIES) {
    const firstKey = memoryCache.keys().next().value;
    if (firstKey) memoryCache.delete(firstKey);
    else break;
  }
  while (staleMemoryCache.size > MAX_MEMORY_CACHE_ENTRIES) {
    const firstKey = staleMemoryCache.keys().next().value;
    if (firstKey) staleMemoryCache.delete(firstKey);
    else break;
  }
}

function cleanHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'");
}

/** ISO-8601 duration (PT3M27S) → seconds. */
function parseIsoDuration(iso: string | undefined): number {
  if (!iso) return 0;
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso);
  if (!m) return 0;
  return Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
}

async function readRedisList(key: string): Promise<YouTubeSongResult[] | null> {
  try {
    const cached = await redisService.get<any>(key);
    if (!cached) return null;
    const parsed: YouTubeSongResult[] =
      typeof cached === 'string' ? JSON.parse(cached) : cached;
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : null;
  } catch (err) {
    console.warn('[youtubeCache] redis read warning:', (err as Error).message);
    return null;
  }
}

async function writeCaches(
  cacheKey: string,
  results: YouTubeSongResult[],
  redisTtlSecs: number
): Promise<void> {
  memoryCache.set(cacheKey, {
    data: results,
    expiresAt: Date.now() + MEMORY_CACHE_TTL_MS,
  });
  staleMemoryCache.set(cacheKey, results);
  // Fire-and-forget: the response must not wait on cache writes.
  redisService.set(cacheKey, JSON.stringify(results), redisTtlSecs).catch(() => {});
  redisService
    .set(`${cacheKey}:stale`, JSON.stringify(results), STALE_REDIS_TTL_SECS)
    .catch(() => {});
}

async function readStale(cacheKey: string): Promise<YouTubeSongResult[] | null> {
  const mem = staleMemoryCache.get(cacheKey);
  if (mem && mem.length > 0) return mem;
  const redisStale = await readRedisList(`${cacheKey}:stale`);
  if (redisStale) staleMemoryCache.set(cacheKey, redisStale);
  return redisStale;
}

/** Fresh-cache lookup shared by trending + search. */
async function readFresh(cacheKey: string): Promise<YouTubeSongResult[] | null> {
  pruneMemoryCache();
  const mem = memoryCache.get(cacheKey);
  if (mem && Date.now() < mem.expiresAt) return mem.data;
  const redisFresh = await readRedisList(cacheKey);
  if (redisFresh) {
    memoryCache.set(cacheKey, {
      data: redisFresh,
      expiresAt: Date.now() + MEMORY_CACHE_TTL_MS,
    });
    staleMemoryCache.set(cacheKey, redisFresh);
    return redisFresh;
  }
  return null;
}

/**
 * Singleflight wrapper: N concurrent identical misses share one
 * upstream execution (and one quota reserve).
 */
function singleflight(
  key: string,
  work: () => Promise<YouTubeListResult>
): Promise<YouTubeListResult> {
  const pending = inFlight.get(key);
  if (pending) return pending;
  const promise = work().finally(() => {
    inFlight.delete(key);
  });
  inFlight.set(key, promise);
  return promise;
}

async function fetchYouTubeJson(url: URL): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw classifyYouTubeApiError(response.status, body);
    }
    return await response.json();
  } catch (err) {
    if (err instanceof MusicUpstreamError) throw err;
    if ((err as Error).name === 'AbortError') {
      throw new MusicUpstreamError('UPSTREAM_TIMEOUT', 'YouTube API timed out');
    }
    throw new MusicUpstreamError(
      'UPSTREAM_NETWORK',
      `YouTube API unreachable: ${(err as Error).message}`
    );
  } finally {
    clearTimeout(timer);
  }
}

function mapVideoItems(items: any[], withDuration: boolean): YouTubeSongResult[] {
  return items
    .filter((item) => item.id?.videoId || (withDuration && item.id))
    .map((item) => {
      const videoId = item.id?.videoId || item.id;
      const thumb =
        item.snippet?.thumbnails?.medium?.url ||
        item.snippet?.thumbnails?.high?.url ||
        item.snippet?.thumbnails?.default?.url ||
        '';
      return {
        id: videoId,
        youtubeVideoId: videoId,
        title: cleanHtmlEntities(item.snippet?.title || 'Unknown Track'),
        artist: cleanHtmlEntities(item.snippet?.channelTitle || 'Artist'),
        thumbnail: thumb,
        duration: withDuration ? parseIsoDuration(item.contentDetails?.duration) : 0,
        source: 'youtube' as const,
      };
    });
}

/**
 * Real YouTube music charts via videos.list?chart=mostPopular.
 * Costs 1 quota unit; shared across ALL users via cache. Stale chart
 * beats an error banner every time.
 */
export async function getTrendingYouTubeResult(
  regionCode = 'IN',
  maxResults = 40
): Promise<YouTubeListResult> {
  const cacheKey = `pd:music:yt:trending:v2:${regionCode}`;
  const fresh = await readFresh(cacheKey);
  if (fresh) return { results: fresh, stale: false };

  return singleflight(cacheKey, async () => {
    // Re-check inside the flight: a just-finished twin may have
    // populated the cache while this caller queued.
    const rechecked = await readFresh(cacheKey);
    if (rechecked) return { results: rechecked, stale: false };

    const stale = await readStale(cacheKey);
    const apiKey = process.env.YOUTUBE_API_KEY;
    if (!apiKey) {
      if (stale) return { results: stale, stale: true };
      throw new MusicUpstreamError(
        'NOT_CONFIGURED',
        'YouTube trending is not configured on the server'
      );
    }

    const url = new URL('https://www.googleapis.com/youtube/v3/videos');
    url.searchParams.set('part', 'snippet,contentDetails');
    url.searchParams.set('chart', 'mostPopular');
    url.searchParams.set('videoCategoryId', '10'); // Music
    url.searchParams.set('regionCode', regionCode);
    url.searchParams.set('maxResults', String(maxResults));
    url.searchParams.set('key', apiKey);

    // Trending costs 1 unit, so one retry on a transient failure is
    // cheap insurance; each attempt reserves honestly.
    let lastError: MusicUpstreamError | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!(await reserveYouTubeQuota(YOUTUBE_TRENDING_COST_UNITS))) {
        if (stale) return { results: stale, stale: true };
        throw new MusicUpstreamError(
          'QUOTA_EXHAUSTED',
          'YouTube daily quota exhausted',
          { retryAfterMs: 60 * 60 * 1000 }
        );
      }
      try {
        const data = await fetchYouTubeJson(url);
        const results = mapVideoItems(data.items || [], true);
        if (results.length > 0) {
          await writeCaches(cacheKey, results, TRENDING_REDIS_TTL_SECS);
        }
        return { results, stale: false };
      } catch (err) {
        lastError = err as MusicUpstreamError;
        if (!lastError.retryable || attempt === 1) break;
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    if (stale) return { results: stale, stale: true };
    throw lastError ?? new MusicUpstreamError('UPSTREAM_UNAVAILABLE', 'YouTube trending unavailable');
  });
}

export async function getTrendingYouTube(
  regionCode = 'IN',
  maxResults = 40
): Promise<YouTubeSongResult[]> {
  return (await getTrendingYouTubeResult(regionCode, maxResults)).results;
}

export async function searchYouTubeResult(
  query: string,
  userId?: string
): Promise<YouTubeListResult> {
  const safe = query.trim().slice(0, 100);
  if (!safe) return { results: [], stale: false };

  const cacheKey = `pd:music:yt:search:v2:${safe.toLowerCase().replace(/\s+/g, ' ')}`;
  const fresh = await readFresh(cacheKey);
  if (fresh) return { results: fresh, stale: false };

  // Someone else's search for the same words may be running. If it fails
  // on THEIR daily limit, that says nothing about this user's.
  const shared = inFlight.get(cacheKey);
  if (shared) {
    try {
      return await shared;
    } catch (err) {
      if (!(err instanceof MusicUpstreamError) || err.code !== 'USER_QUOTA_EXHAUSTED') throw err;
    }
  }

  return singleflight(cacheKey, async () => {
    const rechecked = await readFresh(cacheKey);
    if (rechecked) return { results: rechecked, stale: false };

    const stale = await readStale(cacheKey);
    const apiKey = process.env.YOUTUBE_API_KEY;
    if (!apiKey) {
      if (stale) return { results: stale, stale: true };
      throw new MusicUpstreamError(
        'NOT_CONFIGURED',
        'YouTube search is not configured on the server'
      );
    }
    if (!(await reserveUserSearch(userId))) {
      if (stale) return { results: stale, stale: true };
      throw new MusicUpstreamError(
        'USER_QUOTA_EXHAUSTED',
        'Daily YouTube search limit reached for this account',
        { retryAfterMs: 60 * 60 * 1000 }
      );
    }
    if (!(await reserveYouTubeQuota(YOUTUBE_SEARCH_COST_UNITS))) {
      if (stale) return { results: stale, stale: true };
      throw new MusicUpstreamError(
        'QUOTA_EXHAUSTED',
        'YouTube daily quota exhausted',
        { retryAfterMs: 60 * 60 * 1000 }
      );
    }

    const url = new URL('https://www.googleapis.com/youtube/v3/search');
    url.searchParams.set('part', 'snippet');
    url.searchParams.set('type', 'video');
    url.searchParams.set('videoCategoryId', '10'); // Music category
    url.searchParams.set('videoEmbeddable', 'true');
    url.searchParams.set('videoSyndicated', 'true');
    url.searchParams.set('maxResults', '40');
    url.searchParams.set('q', `${safe} official audio music`);
    url.searchParams.set('key', apiKey);

    // No automatic retry: a search.list attempt costs 100 units
    // whether it succeeds or not. Stale-or-typed-error instead.
    try {
      const data = await fetchYouTubeJson(url);
      const results = mapVideoItems(data.items || [], false);
      // Never cache an empty result (a transient hiccup would pin
      // "no results" for up to 24h); a genuine empty 200 still
      // returns as an honest empty list.
      if (results.length > 0) {
        await writeCaches(cacheKey, results, SEARCH_REDIS_TTL_SECS);
      }
      return { results, stale: false };
    } catch (err) {
      if (stale) return { results: stale, stale: true };
      throw err;
    }
  });
}

export async function searchYouTube(query: string): Promise<YouTubeSongResult[]> {
  return (await searchYouTubeResult(query)).results;
}
