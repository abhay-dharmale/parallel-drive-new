/**
 * requestRetry.ts — authFetch retry policy and user-facing copy for
 * transient server failures (pure, no imports; behaviourally tested).
 *
 * authFetch used to have two one-way retry branches: a 401 refresh
 * retry that returned whatever came back (even a 503 AUTH_UNAVAILABLE)
 * and a 503 retry that returned whatever came back (even a 401 from a
 * token that went stale meanwhile). Each retry also got a fresh 10s on
 * top of the 12s first attempt (22.4s worst case). Policy now:
 *  - at most ONE auth refresh and ONE AUTH_UNAVAILABLE retry per call,
 *    in whichever order the server asks for them;
 *  - every retry fits inside one overall deadline; a retry that would
 *    get less than MIN_RETRY_BUDGET_MS is skipped and the last
 *    response is returned as-is.
 */

export const REQUEST_TIMEOUT_MS = 12_000;
/** Extra wall time the retries may add on top of the first attempt. */
export const RETRY_EXTRA_BUDGET_MS = 8_000;
export const RETRY_ATTEMPT_TIMEOUT_MS = 10_000;
export const MIN_RETRY_BUDGET_MS = 2_000;
export const AUTH_UNAVAILABLE_BACKOFF_MS = 400;

/** authFetch throws exactly this when its own timeout fires. */
export const TIMEOUT_MESSAGE = 'Connection timed out. Please check your network and try again.';

export type RetryAction = 'refresh_auth' | 'retry_auth_unavailable' | 'done';

export interface RetryState {
  status: number;
  /** `code` field of a JSON error body, when read. */
  code: string | null;
  refreshed: boolean;
  retriedUnavailable: boolean;
  /** Requests to /auth/ endpoints never trigger a refresh loop. */
  isAuthPath: boolean;
}

export function nextRetryAction(s: RetryState): RetryAction {
  if (s.status === 401 && !s.refreshed && !s.isAuthPath) return 'refresh_auth';
  // requireAuth answers 503 AUTH_UNAVAILABLE before any route handler
  // runs, so retrying is side-effect free even for POST /create.
  if (s.status === 503 && s.code === 'AUTH_UNAVAILABLE' && !s.retriedUnavailable) {
    return 'retry_auth_unavailable';
  }
  return 'done';
}

/** Overall deadline for one authFetch call. */
export function requestDeadline(startedAt: number, firstAttemptMs: number): number {
  return startedAt + firstAttemptMs + RETRY_EXTRA_BUDGET_MS;
}

/** Timeout for the next retry, or null when no useful retry fits. */
export function retryTimeoutMs(deadline: number, now: number, waitMs = 0): number | null {
  const remaining = deadline - now - waitMs;
  if (remaining < MIN_RETRY_BUDGET_MS) return null;
  return Math.min(RETRY_ATTEMPT_TIMEOUT_MS, remaining);
}

export interface ServerFailure {
  status?: number;
  code?: string | null;
  message?: string | null;
}

/**
 * The calm "server is waking up / link is weak" copy, for failures
 * where tapping again is the right move. `actionLabel` is the button
 * the user should tap (e.g. 'Start driving', 'Join drive'). Returns
 * null when the failure is not transient — the caller shows its own
 * specific message.
 */
export function transientFailureCopy(f: ServerFailure, actionLabel: string): string | null {
  const message = (f.message ?? '').toLowerCase();
  const transient =
    f.code === 'AUTH_UNAVAILABLE' ||
    (typeof f.status === 'number' && f.status >= 500) ||
    message === TIMEOUT_MESSAGE.toLowerCase() ||
    message.includes('timed out') ||
    message.includes('abort') ||
    message.includes('network') ||
    message.includes('auth verification') ||
    message.includes('failed to fetch');
  return transient ? `Connecting to the server — please tap ${actionLabel} again.` : null;
}
