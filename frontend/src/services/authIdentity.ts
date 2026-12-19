/**
 * authIdentity.ts — when is it safe to mint a NEW anonymous identity?
 * (pure, no imports; behaviourally tested).
 *
 * The user id IS the drive membership (sessions.creator_id /
 * partner_id), the RevenueCat appUserID (host-paid Pro), and the
 * sender id partners validate every broadcast against. Replacing it
 * mid-drive silently removes the user from their own drive (every
 * backend call 403s) and detaches their purchase — while AppContext
 * still holds the old id.
 *
 * The old token path replaced it on any of:
 *  - refreshSession() failing for ANY reason (a network blip on a
 *    weak link, a tower handoff) → signInAnonymously();
 *  - getSession() stalling past 4s (storage lock) → null token →
 *    authFetch's "no token" branch → signInAnonymously();
 *  - any backend 401 (e.g. phone clock skew making a memoised token
 *    look fresh) → signOut() + signInAnonymously().
 *
 * Policy: a new identity is minted only when there is no persisted
 * session at all (first launch / cleared storage) or when the
 * refresh token is DEFINITIVELY rejected by the auth server. Network
 * and server-side failures keep the identity and surface as an
 * ordinary failed request that the caller's retry/backoff handles.
 */

export interface AuthErrorLike {
  name?: string;
  status?: number;
  code?: string;
  message?: string;
}

/** Refresh-token rejections that mean the identity is unrecoverable. */
const DEFINITIVE_CODES = new Set([
  'refresh_token_not_found',
  'refresh_token_already_used',
  'session_not_found',
  'session_expired',
  'user_not_found',
  'user_banned',
  'bad_jwt',
  'invalid_grant',
]);

export function isDefinitiveAuthFailure(error: AuthErrorLike | null | undefined): boolean {
  if (!error) return false;
  // supabase-js marks transport failures (offline, DNS, timeout,
  // captive portal) as retryable — never identity-ending.
  if (error.name === 'AuthRetryableFetchError') return false;
  if (error.name === 'AuthSessionMissingError') return true;
  if (typeof error.code === 'string' && DEFINITIVE_CODES.has(error.code)) return true;
  // An API answer of 400/401/403 to a refresh is the server rejecting
  // the refresh token itself; 0/undefined/5xx/429 are transient.
  return typeof error.status === 'number' && [400, 401, 403].includes(error.status);
}

/** Resolve within `ms` or yield `fallback` (the promise keeps running). */
export function withTimeout<T, F>(promise: Promise<T>, ms: number, fallback: F): Promise<T | F> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(fallback);
      }
    }, ms);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(fallback);
      }
    );
  });
}

/** Outcome of resolving the current access token. */
export type TokenResolution =
  | { kind: 'token'; token: string }
  /** No persisted session exists: minting an identity is correct. */
  | { kind: 'no_session' }
  /** The refresh token was rejected: the identity is unrecoverable. */
  | { kind: 'identity_lost' }
  /** Transient (timeout, offline, storage lock): keep the identity. */
  | { kind: 'transient' };

export function mayMintIdentity(resolution: TokenResolution): boolean {
  return resolution.kind === 'no_session' || resolution.kind === 'identity_lost';
}
