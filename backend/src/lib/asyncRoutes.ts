/**
 * asyncRoutes.ts — route-level async error safety (pure, no imports).
 *
 * Express 4 does not observe the promise an async handler returns.
 * A throw that escapes a handler's own try/catch (a TypeError from a
 * malformed body, a rejected upstream call outside the try) became an
 * unhandled rejection: the request hung until the client timed out,
 * the serverless invocation was held open, and on a long-running Node
 * host the default unhandled-rejection policy kills the process for
 * every user. Wrapping each handler forwards those failures to the
 * global error handler, which answers with a JSON error.
 */

type Handler = (req: any, res: any, next: (err?: unknown) => void) => unknown;

export function catchAsync(handler: Handler): Handler {
  return (req, res, next) => {
    try {
      const result = handler(req, res, next);
      if (result && typeof (result as Promise<unknown>).then === 'function') {
        (result as Promise<unknown>).then(undefined, next);
      }
      return result;
    } catch (err) {
      next(err);
      return undefined;
    }
  };
}

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

/**
 * Patch a router so every handler registered through get/post/put/
 * patch/delete is wrapped by catchAsync. Error middleware (arity 4)
 * is left untouched. Returns the same router.
 */
export function withAsyncErrors<R>(router: R): R {
  const target = router as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const method of METHODS) {
    const original = target[method];
    if (typeof original !== 'function') continue;
    target[method] = function patched(this: unknown, path: unknown, ...handlers: unknown[]) {
      const wrapped = handlers.map((h) =>
        typeof h === 'function' && (h as Handler).length < 4 ? catchAsync(h as Handler) : h
      );
      return original.call(router, path, ...wrapped);
    };
  }
  return router;
}

/**
 * Map an error reaching the global handler to a client status.
 * body-parser errors carry a 4xx `status` (400 malformed JSON,
 * 413 payload too large, 415 charset) and must not surface as 500s;
 * CORS refusals are 403. Everything else is a 500.
 */
export function errorStatus(err: unknown): number {
  const e = err as { status?: unknown; statusCode?: unknown; message?: unknown } | null;
  const raw = typeof e?.status === 'number' ? e.status : typeof e?.statusCode === 'number' ? e.statusCode : null;
  if (raw !== null && raw >= 400 && raw < 500) return raw;
  if (typeof e?.message === 'string' && e.message.startsWith('CORS blocked')) return 403;
  return 500;
}

/** A request-body field as a bounded string, or '' for any non-string. */
export function bodyString(value: unknown, maxLength = 256): string {
  return typeof value === 'string' ? value.slice(0, maxLength) : '';
}

/**
 * Status for a failed end-user token verification. Only a real
 * rejection of the token is a 401: the client treats 401 as "my token
 * is bad" and re-authenticates. An auth-server outage or timeout
 * (supabase-js AuthRetryableFetchError, 5xx, status 0) is a 503 the
 * client simply retries — answering 401 there pushed every client on a
 * bad upstream day into a token refresh storm.
 */
export function authFailureStatus(error: unknown): 401 | 503 {
  const e = error as { name?: unknown; status?: unknown } | null;
  if (!e) return 401;
  if (e.name === 'AuthRetryableFetchError') return 503;
  if (typeof e.status === 'number' && (e.status === 0 || e.status >= 500)) return 503;
  return 401;
}
