import { authFailureStatus } from './asyncRoutes';

// One retry on transient auth-verification failure (PR #45). The
// first request after a cold start pays Vercel + Supabase Auth TLS
// setup; a stall there surfaced as 503 AUTH_UNAVAILABLE and the
// user had to tap Start driving twice. A definitive rejection
// (401-class) is never retried — the token is simply bad.

export interface AuthVerifyResult<U> {
  user: U | null;
  error: unknown;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function verifyTokenWithRetry<U>(
  getUser: () => Promise<AuthVerifyResult<U>>,
  opts: { backoffMs?: number; sleepFn?: (ms: number) => Promise<void> } = {}
): Promise<AuthVerifyResult<U>> {
  const backoffMs = opts.backoffMs ?? 250;
  const wait = opts.sleepFn ?? sleep;
  try {
    const first = await getUser();
    if (first.user || !first.error) return first;
    if (authFailureStatus(first.error) !== 503) return first;
    await wait(backoffMs);
    return await getUser();
  } catch (err) {
    // Thrown errors are the AbortError/timeout class (the bounded
    // fetch in supabaseClient) — transient by construction here.
    await wait(backoffMs);
    return getUser();
  }
}
