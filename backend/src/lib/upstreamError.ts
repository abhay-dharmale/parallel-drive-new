/**
 * upstreamError.ts — "the database did not answer" as a distinct
 * outcome (pure). Session lookups used to fold it into 404 / 403;
 * the app reads those as "this drive is gone / you are not in it"
 * and forgets a drive that is still running.
 */
export class UpstreamUnavailableError extends Error {
  constructor(what: string, cause?: { message?: string } | null) {
    super(`${what} unavailable: ${cause?.message ?? 'unknown error'}`);
    this.name = 'UpstreamUnavailableError';
  }
}

/** PostgREST's "0 rows" for .single(): a real answer, not a fault. */
const NO_ROWS = 'PGRST116';

export function assertLookupAnswered(
  error: { code?: string; message?: string } | null | undefined,
  what: string
): void {
  if (error && error.code !== NO_ROWS) throw new UpstreamUnavailableError(what, error);
}

/** 503 is retryable for the client; everything else stays 500. */
export function failureStatus(err: unknown): 500 | 503 {
  return err instanceof UpstreamUnavailableError ? 503 : 500;
}
