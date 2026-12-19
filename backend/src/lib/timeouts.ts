/**
 * timeouts.ts — hard time budgets for backend upstream calls (pure).
 *
 * The service-role Supabase client and the Upstash REST client had no
 * timeout. A stalled Supabase/Upstash request held the serverless
 * invocation open until the platform killed it (the client saw a
 * generic gateway error after its own 8–12s budget, with no JSON body)
 * and, on a weak upstream day, every heartbeat/music call queued behind
 * it. Budgets sit under the client's per-call budgets so the backend
 * answers first with a real error the client can back off on.
 */

/** Per-request budget for Supabase REST/Auth/RPC calls. */
export const DB_CALL_TIMEOUT_MS = 7_000;
/** Redis is a cache: a slow cache is a miss, never a stall. */
export const CACHE_CALL_TIMEOUT_MS = 1_500;

type FetchLike = (input: any, init?: any) => Promise<any>;

/**
 * Wrap a fetch so every call is aborted after `ms`, combined with any
 * caller signal (supabase-js passes its own for cancellation).
 */
export function fetchWithTimeout(baseFetch: FetchLike, ms: number): FetchLike {
  return (input, init = {}) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    const callerSignal: AbortSignal | undefined = init?.signal;
    const onAbort = () => controller.abort();
    if (callerSignal) {
      if (callerSignal.aborted) controller.abort();
      else callerSignal.addEventListener('abort', onAbort, { once: true });
    }
    return baseFetch(input, { ...init, signal: controller.signal }).finally(() => {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onAbort);
    });
  };
}

export class UpstreamTimeoutError extends Error {
  constructor(label: string, ms: number) {
    super(`${label} timed out after ${ms}ms`);
    this.name = 'UpstreamTimeoutError';
  }
}

/** Reject with UpstreamTimeoutError if `promise` has not settled in `ms`. */
export function raceTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new UpstreamTimeoutError(label, ms)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
