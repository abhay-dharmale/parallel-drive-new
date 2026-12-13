/**
 * musicUpstreamError.ts — typed upstream failures for the music
 * proxy (PR #35).
 *
 * Before, every failure collapsed into "temporarily unavailable"
 * (or worse, an empty array indistinguishable from "no results"):
 * quota exhaustion, a missing API key, a Google auth refusal and a
 * network timeout all looked identical to the client, so the UI
 * could only say "Could not load trending right now". Routes now
 * return { error, code, retryable } and the client renders copy
 * that matches the actual cause.
 */

export type MusicUpstreamCode =
  | 'QUOTA_EXHAUSTED'
  | 'USER_QUOTA_EXHAUSTED'
  | 'NOT_CONFIGURED'
  | 'UPSTREAM_AUTH'
  | 'UPSTREAM_TIMEOUT'
  | 'UPSTREAM_NETWORK'
  | 'UPSTREAM_UNAVAILABLE';

export class MusicUpstreamError extends Error {
  readonly code: MusicUpstreamCode;
  readonly httpStatus: number;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;

  constructor(
    code: MusicUpstreamCode,
    message: string,
    opts?: { httpStatus?: number; retryable?: boolean; retryAfterMs?: number }
  ) {
    super(message);
    this.name = 'MusicUpstreamError';
    this.code = code;
    this.httpStatus =
      opts?.httpStatus ??
      (code === 'QUOTA_EXHAUSTED' || code === 'USER_QUOTA_EXHAUSTED'
        ? 429
        : code === 'UPSTREAM_TIMEOUT'
          ? 504
          : code === 'NOT_CONFIGURED'
            ? 503
            : 502);
    this.retryable =
      opts?.retryable ??
      (code === 'UPSTREAM_TIMEOUT' ||
        code === 'UPSTREAM_NETWORK' ||
        code === 'UPSTREAM_UNAVAILABLE');
    this.retryAfterMs = opts?.retryAfterMs;
  }
}

export function isMusicUpstreamError(err: unknown): err is MusicUpstreamError {
  return err instanceof MusicUpstreamError;
}

/**
 * Classify a Google YouTube Data API error response. Google returns
 * { error: { code, message, errors: [{ reason }] } } — the reason
 * distinguishes quota (retry tomorrow / serve stale) from a bad key
 * (operator action) from a plain refusal.
 */
export function classifyYouTubeApiError(
  status: number,
  bodyText: string
): MusicUpstreamError {
  let reason = '';
  let message = '';
  try {
    const parsed = JSON.parse(bodyText);
    message = String(parsed?.error?.message || '');
    reason = String(parsed?.error?.errors?.[0]?.reason || parsed?.error?.status || '');
  } catch {
    message = (bodyText || '').slice(0, 200);
  }
  const hay = `${reason} ${message}`.toLowerCase();
  if (
    hay.includes('quota') ||
    hay.includes('dailylimit') ||
    hay.includes('rateLimitExceeded'.toLowerCase())
  ) {
    return new MusicUpstreamError(
      'QUOTA_EXHAUSTED',
      'YouTube daily quota exhausted',
      { retryAfterMs: 60 * 60 * 1000 }
    );
  }
  if (hay.includes('keyinvalid') || hay.includes('api key not valid')) {
    return new MusicUpstreamError('NOT_CONFIGURED', 'YouTube API key invalid');
  }
  if (status === 401 || status === 403) {
    return new MusicUpstreamError(
      'UPSTREAM_AUTH',
      `YouTube API refused the request (${status})${message ? `: ${message}` : ''}`
    );
  }
  if (status >= 500) {
    return new MusicUpstreamError(
      'UPSTREAM_UNAVAILABLE',
      `YouTube API error ${status}`
    );
  }
  return new MusicUpstreamError(
    'UPSTREAM_UNAVAILABLE',
    `YouTube API returned ${status}${message ? `: ${message}` : ''}`,
    { retryable: false }
  );
}
