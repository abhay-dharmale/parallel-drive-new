/**
 * Redis service using @upstash/redis REST client.
 *
 * Upstash provides a REST API (HTTPS) — ioredis is a TCP client and cannot
 * connect to the https:// endpoint. We use @upstash/redis which is the
 * correct REST adapter for Upstash Redis.
 *
 * Environment variables:
 *   UPSTASH_REDIS_REST_URL   — e.g. https://apparent-quail-88777.upstash.io
 *   UPSTASH_REDIS_REST_TOKEN — Upstash REST token
 */
import { Redis } from '@upstash/redis';

let redis: Redis | null = null;

function getRedis(): Redis | null {
  if (redis) return redis;

  const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.UPSTASH_REDIS_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.UPSTASH_REDIS_TOKEN;

  if (!url || !token) {
    console.warn('[redis] UPSTASH_REDIS_REST_URL or UPSTASH_REDIS_REST_TOKEN not set — caching disabled');
    return null;
  }

  try {
    redis = new Redis({ url, token });
    return redis;
  } catch (err) {
    console.warn('[redis] init failed:', (err as Error).message);
    return null;
  }
}

// High-performance in-memory cache fallback with TTL support
interface CacheEntry {
  value: string;
  expiresAt: number;
}

const memoryCache = new Map<string, CacheEntry>();
const MAX_MEM_CACHE_ENTRIES = 500;

function pruneMemoryCache(): void {
  const now = Date.now();
  for (const [k, v] of memoryCache.entries()) {
    if (now >= v.expiresAt) {
      memoryCache.delete(k);
    }
  }
  while (memoryCache.size > MAX_MEM_CACHE_ENTRIES) {
    const firstKey = memoryCache.keys().next().value;
    if (firstKey) memoryCache.delete(firstKey);
    else break;
  }
}

const redisService = {
  async get<T = any>(key: string): Promise<T | null> {
    // 1. Fast path: check in-memory cache first (< 0.1ms)
    const mem = memoryCache.get(key);
    if (mem) {
      if (Date.now() < mem.expiresAt) {
        try {
          return JSON.parse(mem.value) as T;
        } catch {
          return mem.value as unknown as T;
        }
      } else {
        memoryCache.delete(key);
      }
    }

    // 2. Slow path: check remote Redis if available
    const r = getRedis();
    if (!r) return null;
    try {
      const value = await r.get<T>(key);
      if (value !== null && value !== undefined) {
        // Populate in-memory cache
        const strVal = typeof value === 'string' ? value : JSON.stringify(value);
        memoryCache.set(key, { value: strVal, expiresAt: Date.now() + 60_000 });
        return value;
      }
      return null;
    } catch (err) {
      console.warn('[redis] get error:', (err as Error).message);
      return null;
    }
  },

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    // 1. Always write to in-memory cache immediately
    pruneMemoryCache();
    memoryCache.set(key, {
      value,
      expiresAt: Date.now() + Math.max(1, ttlSeconds) * 1000,
    });

    // 2. Write to remote Redis if available
    const r = getRedis();
    if (!r) return;
    try {
      await r.set(key, value, { ex: ttlSeconds });
    } catch (err) {
      console.warn('[redis] set error:', (err as Error).message);
    }
  },

  async del(key: string): Promise<void> {
    memoryCache.delete(key);
    const r = getRedis();
    if (!r) return;
    try {
      await r.del(key);
    } catch {
      // silent
    }
  },
};

export default redisService;
