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

const redisService = {
  async get(key: string): Promise<string | null> {
    const r = getRedis();
    if (!r) return null;
    try {
      const value = await r.get<string>(key);
      return value ?? null;
    } catch (err) {
      console.warn('[redis] get error:', (err as Error).message);
      return null;
    }
  },

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    const r = getRedis();
    if (!r) return;
    try {
      await r.set(key, value, { ex: ttlSeconds });
    } catch (err) {
      console.warn('[redis] set error:', (err as Error).message);
    }
  },

  async del(key: string): Promise<void> {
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
