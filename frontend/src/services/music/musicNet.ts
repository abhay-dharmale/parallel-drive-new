/**
 * musicNet.ts — bounded, retrying HTTP for music endpoints (PR #35).
 *
 * Before this module every music fetch invented its own policy (or had
 * none): Spotify search / iTunes / top-tracks fetches had NO timeout,
 * authFetch defaulted to 30s, and a transient 5xx or a dropped packet
 * on weak mobile data surfaced as a dead spinner or a generic
 * "couldn't load" with no retry. The rules here:
 *
 * - Every request has a hard timeout (AbortController), so no spinner
 *   can outlive its budget.
 * - Only idempotent GETs retry, once, with jittered backoff, and only
 *   on failures a retry can plausibly fix (network error, timeout,
 *   5xx, 429 with a short Retry-After). 4xx answers are final — they
 *   are classified and surfaced, never retried into a quota burn.
 * - Failures are typed (MusicServiceError.code) so the UI can tell
 *   quota from network from auth instead of one generic banner.
 *
 * Pure module (no React Native imports) so it is behaviourally
 * testable with a mock fetch.
 */

export type MusicErrorCode =
  | 'network'
  | 'timeout'
  | 'quota'
  | 'rate_limited'
  | 'auth'
  | 'forbidden'
  | 'not_configured'
  | 'upstream'
  | 'unknown';

export class MusicServiceError extends Error {
  readonly code: MusicErrorCode;
  readonly status?: number;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;

  constructor(
    code: MusicErrorCode,
    message: string,
    opts?: { status?: number; retryable?: boolean; retryAfterMs?: number }
  ) {
    super(message);
    this.name = 'MusicServiceError';
    this.code = code;
    this.status = opts?.status;
    this.retryable = opts?.retryable ?? (code === 'network' || code === 'timeout' || code === 'upstream');
    this.retryAfterMs = opts?.retryAfterMs;
  }
}

/** User-facing copy per code — one place, so every surface agrees. */
export function musicErrorMessage(code: MusicErrorCode, what: string): string {
  switch (code) {
    case 'quota':
      return `${what} hit today's usage limit — try again later, or use another source.`;
    case 'rate_limited':
      return `Too many requests — wait a moment and try ${what} again.`;
    case 'auth':
      return `Your session expired — reopen the app and try ${what} again.`;
    case 'forbidden':
      return `${what} isn't available for this account right now.`;
    case 'not_configured':
      return `${what} isn't set up on the server yet — try another source.`;
    case 'timeout':
      return `${what} took too long — check your connection and tap to retry.`;
    case 'network':
      return `No connection — check your network and tap to retry ${what}.`;
    default:
      return `${what} is temporarily unavailable — tap to retry.`;
  }
}

/**
 * Classify an HTTP failure from our backend (which returns
 * { error, code }) or a provider. Backend codes win when present;
 * otherwise the status decides. 403 from the music proxy used to mean
 * "no paired drive" (the old gate) and was shown as a connection
 * problem — it is now a genuine forbidden/quota distinction.
 */
export function classifyHttpError(
  status: number,
  bodyCode?: string | null,
  retryAfterMs?: number
): MusicServiceError {
  const code = (bodyCode || '').toUpperCase();
  if (code.includes('QUOTA')) {
    return new MusicServiceError('quota', 'Usage limit reached', { status, retryable: false, retryAfterMs });
  }
  if (code === 'RATE_LIMITED' || status === 429) {
    return new MusicServiceError('rate_limited', 'Too many requests', { status, retryable: true, retryAfterMs });
  }
  if (code.includes('NOT_CONFIGURED') || code.includes('CONFIG')) {
    return new MusicServiceError('not_configured', 'Not configured', { status, retryable: false });
  }
  if (status === 401) {
    return new MusicServiceError('auth', 'Session expired', { status, retryable: false });
  }
  if (status === 403) {
    return new MusicServiceError('forbidden', 'Forbidden', { status, retryable: false });
  }
  if (status === 504 || code.includes('TIMEOUT')) {
    return new MusicServiceError('timeout', 'Upstream timed out', { status, retryable: true });
  }
  if (status >= 500) {
    return new MusicServiceError('upstream', `Upstream error ${status}`, { status, retryable: true });
  }
  return new MusicServiceError('unknown', `Request failed ${status}`, { status, retryable: false });
}

/** Parse a Retry-After header (seconds or HTTP date) into ms, capped. */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  capMs = 30_000,
  nowMs = Date.now()
): number | undefined {
  if (!headerValue) return undefined;
  const secs = Number(headerValue);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, capMs);
  const at = Date.parse(headerValue);
  if (Number.isFinite(at)) return Math.min(Math.max(0, at - nowMs), capMs);
  return undefined;
}

export function backoffMs(attempt: number, baseMs = 350, rand: () => number = Math.random): number {
  // Exponential with full jitter, capped — a weak-network retry must
  // not synchronise every phone in the drive into a thundering herd.
  const ceiling = Math.min(baseMs * 2 ** attempt, 4000);
  return Math.round(ceiling * (0.5 + rand() * 0.5));
}

export interface FetchRetryOptions {
  timeoutMs?: number;
  /** Extra attempts after the first (GETs only). Default 1. */
  retries?: number;
  /** Caller signal (search-as-you-type cancellation). Never retried past an abort. */
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  fetchFn?: typeof fetch;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function isAbortError(err: unknown): boolean {
  return (err as Error)?.name === 'AbortError';
}

/**
 * fetch with a per-attempt timeout and bounded retry for idempotent
 * requests. Non-GET methods are never auto-retried here (a retried
 * play/transfer could restart a track); callers that know a specific
 * retry is safe (401 refresh, device-gone rediscovery) do it
 * explicitly. Returns the final Response (even a 4xx/5xx after
 * retries) so callers classify it; throws MusicServiceError only for
 * network/timeout exhaustion, and rethrows caller aborts untouched.
 */
export async function fetchWithTimeoutRetry(
  url: string,
  init: RequestInit = {},
  opts: FetchRetryOptions = {}
): Promise<Response> {
  const method = (init.method || 'GET').toUpperCase();
  const timeoutMs = opts.timeoutMs ?? 7000;
  const maxAttempts = method === 'GET' ? 1 + Math.max(0, opts.retries ?? 1) : 1;
  const sleep = opts.sleep ?? defaultSleep;
  const fetchFn = opts.fetchFn ?? fetch;

  let lastNetworkError: unknown = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (opts.signal?.aborted) {
      const err = new Error('Aborted');
      err.name = 'AbortError';
      throw err;
    }
    const controller = new AbortController();
    let timedOut = false;
    // Distinguish our timeout abort from the caller's cancellation:
    // a caller abort must propagate instantly and never retry.
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onCallerAbort = () => controller.abort();
    opts.signal?.addEventListener?.('abort', onCallerAbort);
    try {
      const res = await fetchFn(url, { ...init, signal: controller.signal });
      const retryAfterMs = parseRetryAfterMs(
        typeof res.headers?.get === 'function' ? res.headers.get('retry-after') : null
      );
      const retryableStatus =
        res.status >= 500 || (res.status === 429 && (retryAfterMs ?? Infinity) <= 2000);
      if (retryableStatus && attempt < maxAttempts - 1) {
        await sleep(retryAfterMs ?? backoffMs(attempt));
        continue;
      }
      return res;
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      if (isAbortError(err) && !timedOut && !controller.signal.aborted) throw err;
      // Our timeout or a transport failure: retryable for GETs.
      lastNetworkError = timedOut
        ? new MusicServiceError('timeout', `Request timed out after ${timeoutMs}ms`)
        : new MusicServiceError(
            'network',
            (err as Error)?.message || 'Network request failed'
          );
      if (attempt < maxAttempts - 1) {
        await sleep(backoffMs(attempt));
        continue;
      }
      throw lastNetworkError;
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener?.('abort', onCallerAbort);
    }
  }
  // Unreachable (loop always returns or throws), kept for the type checker.
  throw lastNetworkError ?? new MusicServiceError('unknown', 'Request failed');
}

/** Read {code} from a backend error body without consuming success bodies. */
export async function readBackendErrorCode(res: Response): Promise<string | null> {
  try {
    const data = await res.clone().json();
    return typeof data?.code === 'string' ? data.code : null;
  } catch {
    return null;
  }
}
