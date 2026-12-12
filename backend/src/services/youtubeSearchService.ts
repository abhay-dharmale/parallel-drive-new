/**
 * youtubeSearchService.ts
 *
 * Ultra-fast YouTube Music search service.
 * Features 2-tier caching (in-memory + Upstash Redis) to eliminate search latency
 * and preserve Google YouTube API quota limits.
 */

import redisService from './redisService';

export interface YouTubeSongResult {
  id: string;
  title: string;
  artist: string;
  thumbnail: string;
  duration: number;
  source: 'youtube';
  youtubeVideoId: string;
}

interface MemoryCacheEntry {
  data: YouTubeSongResult[];
  expiresAt: number;
}

const memoryCache = new Map<string, MemoryCacheEntry>();
const MEMORY_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const REDIS_CACHE_TTL_SECS = 24 * 60 * 60; // 24 hours
const MAX_MEMORY_CACHE_ENTRIES = 200;

// ─── Global daily quota budget (audit R2-3) ──────────────────────
// search.list costs 100 units against a ~10,000/day project quota;
// unique queries always cache-miss, so per-user limits alone cannot
// protect the day. Every uncached upstream call first reserves its
// unit cost against a global daily budget (Redis counter, memory
// fallback). Over budget, YouTube search/trending degrade to empty
// results — Audius keeps working — instead of the project quota
// dying mid-drive for everyone. Budget is env-tunable for projects
// with a raised quota; default leaves headroom under 10k.
const YOUTUBE_SEARCH_COST_UNITS = 100;
const YOUTUBE_TRENDING_COST_UNITS = 1;

function dailyQuotaBudget(): number {
  const fromEnv = Number(process.env.YOUTUBE_DAILY_QUOTA_BUDGET);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : 8000;
}

async function reserveYouTubeQuota(costUnits: number): Promise<boolean> {
  // Google quota resets at midnight Pacific; key the counter by the
  // Pacific calendar day so the budget window tracks the real one.
  const day = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  try {
    const used = await redisService.incrementBy(
      `pd:music:yt:quota:${day}`,
      costUnits,
      36 * 60 * 60
    );
    if (used > dailyQuotaBudget()) {
      console.warn(
        `[youtubeQuota] daily budget exhausted (${used}/${dailyQuotaBudget()} units); degrading to Audius-only`
      );
      return false;
    }
    return true;
  } catch {
    return true; // counter failure must not break music entirely
  }
}

function pruneMemoryCache(): void {
  const now = Date.now();
  for (const [k, v] of memoryCache.entries()) {
    if (now >= v.expiresAt) {
      memoryCache.delete(k);
    }
  }
  while (memoryCache.size > MAX_MEMORY_CACHE_ENTRIES) {
    const firstKey = memoryCache.keys().next().value;
    if (firstKey) memoryCache.delete(firstKey);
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
  return (Number(m[1] || 0) * 3600) + (Number(m[2] || 0) * 60) + Number(m[3] || 0);
}

/**
 * Real YouTube music charts via videos.list?chart=mostPopular — the
 * YouTube tab's default content. Previously the tab searched the fixed
 * phrase "trending songs lyrics", which is a keyword search, not the
 * charts. Costs 1 quota unit per call (vs 100 for search.list), and
 * contentDetails gives real durations (search results carry duration 0).
 * Cached hard (charts change slowly): memory 30 min / Redis 24 h.
 */
export async function getTrendingYouTube(regionCode = 'IN', maxResults = 15): Promise<YouTubeSongResult[]> {
  const cacheKey = `pd:music:yt:trending:${regionCode}`;
  pruneMemoryCache();

  const mem = memoryCache.get(cacheKey);
  if (mem && Date.now() < mem.expiresAt) {
    return mem.data;
  }

  try {
    const cached = await redisService.get<any>(cacheKey);
    if (cached) {
      const parsed: YouTubeSongResult[] =
        typeof cached === 'string' ? JSON.parse(cached) : cached;
      if (Array.isArray(parsed) && parsed.length > 0) {
        memoryCache.set(cacheKey, { data: parsed, expiresAt: Date.now() + MEMORY_CACHE_TTL_MS });
        return parsed;
      }
    }
  } catch (err) {
    console.warn('[youtubeTrending] redis read warning:', (err as Error).message);
  }

  const apiKey = process.env.YOUTUBE_API_KEY;
  if (!apiKey) {
    return [];
  }
  if (!(await reserveYouTubeQuota(YOUTUBE_TRENDING_COST_UNITS))) {
    return [];
  }

  const url = new URL('https://www.googleapis.com/youtube/v3/videos');
  url.searchParams.set('part', 'snippet,contentDetails');
  url.searchParams.set('chart', 'mostPopular');
  url.searchParams.set('videoCategoryId', '10'); // Music
  url.searchParams.set('regionCode', regionCode);
  url.searchParams.set('maxResults', String(maxResults));
  url.searchParams.set('key', apiKey);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);

  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`YouTube API returned ${response.status}`);
    }

    const data: any = await response.json();
    const items: any[] = data.items || [];

    const results: YouTubeSongResult[] = items
      .filter((item) => item.id)
      .map((item) => {
        const thumb =
          item.snippet?.thumbnails?.medium?.url ||
          item.snippet?.thumbnails?.high?.url ||
          item.snippet?.thumbnails?.default?.url ||
          '';
        return {
          id: item.id,
          youtubeVideoId: item.id,
          title: cleanHtmlEntities(item.snippet?.title || 'Unknown Track'),
          artist: cleanHtmlEntities(item.snippet?.channelTitle || 'Artist'),
          thumbnail: thumb,
          duration: parseIsoDuration(item.contentDetails?.duration),
          source: 'youtube' as const,
        };
      });

    if (results.length > 0) {
      memoryCache.set(cacheKey, { data: results, expiresAt: Date.now() + MEMORY_CACHE_TTL_MS });
      redisService.set(cacheKey, JSON.stringify(results), REDIS_CACHE_TTL_SECS).catch(() => {});
    }

    return results;
  } catch (err) {
    console.warn('[youtubeTrending] API error:', (err as Error).message);
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function searchYouTube(query: string): Promise<YouTubeSongResult[]> {
  const safe = query.trim().slice(0, 100);
  if (!safe) return [];

  const cacheKey = `pd:music:yt:search:${safe.toLowerCase()}`;
  pruneMemoryCache();

  // Tier 1: In-memory LRU cache (< 1ms)
  const mem = memoryCache.get(cacheKey);
  if (mem && Date.now() < mem.expiresAt) {
    return mem.data;
  }

  // Tier 2: Upstash Redis cache (< 25ms)
  try {
    const cached = await redisService.get<any>(cacheKey);
    if (cached) {
      const parsed: YouTubeSongResult[] =
        typeof cached === 'string' ? JSON.parse(cached) : cached;
      if (Array.isArray(parsed) && parsed.length > 0) {
        memoryCache.set(cacheKey, {
          data: parsed,
          expiresAt: Date.now() + MEMORY_CACHE_TTL_MS,
        });
        return parsed;
      }
    }
  } catch (err) {
    console.warn('[youtubeSearch] redis read warning:', (err as Error).message);
  }

  // Tier 3: Fetch from Google YouTube Data API v3
  const apiKey = process.env.YOUTUBE_API_KEY;

  if (apiKey && (await reserveYouTubeQuota(YOUTUBE_SEARCH_COST_UNITS))) {
    const url = new URL('https://www.googleapis.com/youtube/v3/search');
    url.searchParams.set('part', 'snippet');
    url.searchParams.set('type', 'video');
    url.searchParams.set('videoCategoryId', '10'); // Music category
    url.searchParams.set('videoEmbeddable', 'true');
    url.searchParams.set('videoSyndicated', 'true');
    url.searchParams.set('maxResults', '20');
    url.searchParams.set('q', `${safe} official audio music`);
    url.searchParams.set('key', apiKey);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);

    try {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) {
        throw new Error(`YouTube API returned ${response.status}`);
      }

      const data: any = await response.json();
      const items: any[] = data.items || [];

      const results: YouTubeSongResult[] = items
        .filter((item) => item.id?.videoId)
        .map((item) => {
          const rawTitle = item.snippet?.title || 'Unknown Track';
          const cleanTitle = cleanHtmlEntities(rawTitle);
          const artist = cleanHtmlEntities(item.snippet?.channelTitle || 'Artist');
          const thumb =
            item.snippet?.thumbnails?.medium?.url ||
            item.snippet?.thumbnails?.high?.url ||
            item.snippet?.thumbnails?.default?.url ||
            '';

          return {
            id: item.id.videoId,
            youtubeVideoId: item.id.videoId,
            title: cleanTitle,
            artist,
            thumbnail: thumb,
            duration: 0,
            source: 'youtube',
          };
        });

      // Save in caches — never cache an empty result (a transient API
      // hiccup would otherwise pin "no results" for up to 24h in Redis).
      if (results.length > 0) {
        memoryCache.set(cacheKey, {
          data: results,
          expiresAt: Date.now() + MEMORY_CACHE_TTL_MS,
        });
        redisService
          .set(cacheKey, JSON.stringify(results), REDIS_CACHE_TTL_SECS)
          .catch(() => {});
      }

      return results;
    } catch (err) {
      console.warn('[youtubeSearch] API error:', (err as Error).message);
    } finally {
      clearTimeout(timer);
    }
  }

  // Fallback: If YOUTUBE_API_KEY is not yet configured, provide fast suggestions/mock
  return [];
}
