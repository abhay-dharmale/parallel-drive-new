import { authFailureStatus } from './asyncRoutes';
import { raceTimeout } from './timeouts';

// One retry on transient auth-verification failure (PR #45). The
// first request after a cold start pays Vercel + Supabase Auth TLS
// setup; a stall there surfaced as 503 AUTH_UNAVAILABLE and the
// user had to tap Start driving twice. A definitive rejection
// (401-class) is never retried — the token is simply bad.
//
// Time budget: each attempt is capped at AUTH_VERIFY_ATTEMPT_MS and
// the whole verify (attempts + backoff) at AUTH_VERIFY_TOTAL_MS. The
// generic DB budget (7s) would let two attempts take 14.25s — past
// the client's 12s request timeout, so the client aborted before the
// JSON 503 arrived and never ran its own AUTH_UNAVAILABLE retry.
// 4s + 0.25s + 4s leaves ≥3.5s of the client's 12s for the network
// and a serverless cold start.

/** Cap for one supabase.auth.getUser() call. */
export const AUTH_VERIFY_ATTEMPT_MS = 4_000;
/** Cap for the whole verification, retry and backoff included. */
export const AUTH_VERIFY_TOTAL_MS = 8_500;
/** Client-side request budget the verify must answer inside (authFetch). */
export const CLIENT_REQUEST_TIMEOUT_MS = 12_000;

export interface AuthVerifyResult<U> {
  user: U | null;
  error: unknown;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface VerifyOptions {
  backoffMs?: number;
  attemptMs?: number;
  totalMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
  now?: () => number;
}

export async function verifyTokenWithRetry<U>(
  getUser: () => Promise<AuthVerifyResult<U>>,
  opts: VerifyOptions = {}
): Promise<AuthVerifyResult<U>> {
  const backoffMs = opts.backoffMs ?? 250;
  const attemptMs = opts.attemptMs ?? AUTH_VERIFY_ATTEMPT_MS;
  const totalMs = opts.totalMs ?? AUTH_VERIFY_TOTAL_MS;
  const wait = opts.sleepFn ?? sleep;
  const now = opts.now ?? Date.now;
  const startedAt = now();

  const attempt = (ms: number) => raceTimeout(getUser(), ms, 'auth verify');

  let firstError: unknown;
  try {
    const first = await attempt(attemptMs);
    if (first.user || !first.error) return first;
    if (authFailureStatus(first.error) !== 503) return first;
    firstError = first.error;
  } catch (err) {
    // Thrown errors are the timeout class (UpstreamTimeoutError or the
    // bounded fetch's AbortError) — transient by construction here.
    firstError = err;
  }

  // Retry only if a useful attempt still fits inside the total budget;
  // otherwise answer 503 now so the client's own retry gets its turn.
  const remaining = totalMs - (now() - startedAt) - backoffMs;
  if (remaining < 1_000) throw firstError;
  await wait(backoffMs);
  return attempt(Math.min(attemptMs, remaining));
}
