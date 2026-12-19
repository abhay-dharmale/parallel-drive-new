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
import { raceTimeout, CACHE_CALL_TIMEOUT_MS } from '../lib/timeouts';

let redis: Redis | null = null;

function getRedis(): Redis | null {
  if (redis) return redis;

  const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.UPSTASH_REDIS_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.UPSTASH_REDIS_TOKEN;

  if (!url || !token) {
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

/**
 * Synchronously checks and sets in-memory cache to guarantee that asynchronous
 * interleaving cannot cause a stale revision to overwrite a newer cached revision.
 */
function setMemoryCacheIfNewer(
  key: string,
  value: string,
  incomingRevision: number,
  incomingEventId: string,
  ttlSeconds: number
): boolean {
  pruneMemoryCache();
  const existing = memoryCache.get(key);
  if (existing && Date.now() < existing.expiresAt) {
    try {
      const parsed = JSON.parse(existing.value);
      const curRev = Number(parsed.revision ?? 0);
      const curEventId = String(parsed.eventId ?? parsed.event_id ?? '');

      // Reject if cached revision is strictly higher
      if (curRev > incomingRevision) {
        return false;
      }
      // If revisions are equal, only allow if matching identical event_id
      if (curRev === incomingRevision && curEventId !== incomingEventId && curEventId !== '') {
        return false;
      }
    } catch {
      // Malformed entry in memory; allow overwrite
    }
  }

  memoryCache.set(key, {
    value,
    expiresAt: Date.now() + Math.max(1, ttlSeconds) * 1000,
  });
  return true;
}

// Atomic Lua script executed inside Redis engine
const ATOMIC_CAS_LUA_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if current then
  local success, parsed = pcall(cjson.decode, current)
  if success and parsed then
    local curRev = tonumber(parsed.revision) or 0
    local inRev = tonumber(ARGV[2]) or 0
    local curEventId = tostring(parsed.eventId or parsed.event_id or '')
    local inEventId = tostring(ARGV[3] or '')

    if curRev > inRev then
      return 0
    end
    if curRev == inRev and curEventId ~= inEventId and curEventId ~= '' then
      return 0
    end
  end
end

redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[4]))
return 1
`;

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
      const value = await raceTimeout(r.get<T>(key), CACHE_CALL_TIMEOUT_MS, 'redis get');
      if (value !== null && value !== undefined) {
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
    pruneMemoryCache();
    memoryCache.set(key, {
      value,
      expiresAt: Date.now() + Math.max(1, ttlSeconds) * 1000,
    });

    const r = getRedis();
    if (!r) return;
    try {
      await raceTimeout(r.set(key, value, { ex: ttlSeconds }), CACHE_CALL_TIMEOUT_MS, 'redis set');
    } catch (err) {
      console.warn('[redis] set error:', (err as Error).message);
    }
  },

  /**
   * Revision-aware atomic music state update.
   * Uses an atomic Redis Lua script (EVAL) to compare the stored revision
   * with the incoming revision directly on the server, ensuring zero race conditions.
   * If remote Redis is unavailable, synchronous in-memory CAS is used safely.
   */
  async setMusicStateIfNewer(key: string, state: any, ttlSeconds: number): Promise<boolean> {
    const newRevision = Number(state?.revision ?? 1);
    const newEventId = String(state?.eventId ?? state?.event_id ?? '');
    const strVal = typeof state === 'string' ? state : JSON.stringify(state);

    const r = getRedis();
    if (r) {
      try {
        const res = await raceTimeout(
          r.eval(ATOMIC_CAS_LUA_SCRIPT, [key], [strVal, newRevision, newEventId, ttlSeconds]),
          CACHE_CALL_TIMEOUT_MS,
          'redis eval'
        );
        const wasApplied = res === 1 || res === '1';
        if (wasApplied) {
          setMemoryCacheIfNewer(key, strVal, newRevision, newEventId, ttlSeconds);
          return true;
        } else {
          console.warn(`[redis] Atomic CAS rejected stale write for ${key} (revision ${newRevision})`);
          return false;
        }
      } catch (err) {
        console.warn('[redis] Atomic eval failed, using memory fallback:', (err as Error).message);
        return setMemoryCacheIfNewer(key, strVal, newRevision, newEventId, ttlSeconds);
      }
    }

    return setMemoryCacheIfNewer(key, strVal, newRevision, newEventId, ttlSeconds);
  },

  /**
   * Atomic counter increment with TTL on first write (quota guard).
   * Redis INCR when available; in-memory fallback otherwise (per
   * instance — a bound, not an exact global count, when Redis is
   * down). Returns the new value.
   */
  async incrementBy(key: string, amount: number, ttlSeconds: number): Promise<number> {
    const r = getRedis();
    if (r) {
      try {
        const value = await raceTimeout(r.incrby(key, amount), CACHE_CALL_TIMEOUT_MS, 'redis incrby');
        if (value === amount) {
          await raceTimeout(r.expire(key, ttlSeconds), CACHE_CALL_TIMEOUT_MS, 'redis expire').catch(() => {});
        }
        return value;
      } catch (err) {
        console.warn('[redis] incrementBy error:', (err as Error).message);
      }
    }
    pruneMemoryCache();
    const mem = memoryCache.get(key);
    const current =
      mem && Date.now() < mem.expiresAt ? Number(mem.value) || 0 : 0;
    const next = current + amount;
    memoryCache.set(key, {
      value: String(next),
      expiresAt:
        mem && Date.now() < mem.expiresAt
          ? mem.expiresAt
          : Date.now() + Math.max(1, ttlSeconds) * 1000,
    });
    return next;
  },

  async del(key: string): Promise<void> {
    memoryCache.delete(key);
    const r = getRedis();
    if (!r) return;
    try {
      await raceTimeout(r.del(key), CACHE_CALL_TIMEOUT_MS, 'redis del');
    } catch {
      // silent
    }
  },
};

export default redisService;
