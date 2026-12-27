/**
 * spotifyAuthService.ts
 *
 * Secure Spotify OAuth 2.0 PKCE Authentication & Device Keychain Persistence.
 * Tokens are saved permanently in native hardware keychain (expo-secure-store),
 * decoupling user credentials from temporary drive sessions.
 *
 * Guarantees:
 * - Silent background token refresh when access token is within 5 minutes of expiration.
 * - Automatic detection of user account product tier (premium vs free).
 * - Safe error handling without unhandled rejections.
 */

import * as SecureStore from 'expo-secure-store';
import * as WebBrowser from 'expo-web-browser';
import {
  makeRedirectUri,
  ResponseType,
  AuthRequest,
  exchangeCodeAsync,
} from 'expo-auth-session';
import { fetchWithTimeoutRetry } from './musicNet';

WebBrowser.maybeCompleteAuthSession();

const SPOTIFY_CLIENT_ID =
  process.env.EXPO_PUBLIC_SPOTIFY_CLIENT_ID || '3d50a6b243dd4c11a99b426273044a80';
const SPOTIFY_STORAGE_KEY = 'parallel_drive_spotify_tokens';

const SPOTIFY_SCOPES = [
  'user-read-playback-state',
  'user-modify-playback-state',
  'user-read-currently-playing',
  'user-read-private',
  // user-read-email deliberately NOT requested (run-2 Low: scope
  // over-collection). The email was only shown cosmetically as
  // "Connected as …"; display name covers that without collecting
  // or persisting the address. Existing tokens keep their granted
  // scope until reconnect; refreshSpotifyProfile no longer stores it.
  // Powers the Spotify tab's default list ("Your top tracks"). Tokens
  // granted before this scope existed simply lack it — the tab detects
  // that and offers a one-tap reconnect instead of failing.
  'user-top-read',
];

const discovery = {
  authorizationEndpoint: 'https://accounts.spotify.com/authorize',
  tokenEndpoint: 'https://accounts.spotify.com/api/token',
};

/**
 * Non-sensitive fingerprint of the Spotify app this BUILD talks to
 * (last 4 of the effective client ID, which may come from the build
 * environment rather than the hardcoded fallback). Shown in the
 * Spotify tab's refusal box so the user can compare it against the
 * Client ID of the dashboard app they allowlisted accounts on — a
 * mismatch there makes every API call 403 while looking identical.
 */
export function getSpotifyClientIdHint(): string {
  return `…${SPOTIFY_CLIENT_ID.slice(-4)}`;
}

export interface SpotifyTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number; // Unix timestamp in ms
  scope: string;
  clientId?: string;
  userEmail?: string;
  displayName?: string;
  product?: string; // 'premium' | 'free' | 'open'
}

let memoryTokens: SpotifyTokens | null = null;
let refreshPromise: Promise<string | null> | null = null;

// ── Secure Storage Operations ─────────────────────────────────────────────────

export async function getStoredSpotifyTokens(): Promise<SpotifyTokens | null> {
  if (memoryTokens) {
    if (memoryTokens.clientId && memoryTokens.clientId === SPOTIFY_CLIENT_ID) {
      return memoryTokens;
    }
    memoryTokens = null;
  }
  try {
    const raw = await SecureStore.getItemAsync(SPOTIFY_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SpotifyTokens;
    // Invalidate tokens linked under a previous Spotify app Client ID (or pre-migration
    // tokens without clientId) so users cleanly re-auth against the current app instead of
    // hitting 403/invalid_grant against a different developer app.
    if (parsed.clientId !== SPOTIFY_CLIENT_ID) {
      await clearSpotifyTokens();
      return null;
    }
    memoryTokens = parsed;
    return parsed;
  } catch (err) {
    console.warn('[spotifyAuth] failed to read stored tokens:', err);
    return null;
  }
}

export async function saveSpotifyTokens(tokens: SpotifyTokens): Promise<void> {
  const stamped: SpotifyTokens = { ...tokens, clientId: SPOTIFY_CLIENT_ID };
  memoryTokens = stamped;
  summaryCache = null;
  try {
    await SecureStore.setItemAsync(SPOTIFY_STORAGE_KEY, JSON.stringify(stamped));
  } catch (err) {
    console.warn('[spotifyAuth] failed to save tokens to secure store:', err);
  }
}

export async function clearSpotifyTokens(): Promise<void> {
  memoryTokens = null;
  summaryCache = null;
  try {
    await SecureStore.deleteItemAsync(SPOTIFY_STORAGE_KEY);
  } catch (err) {
    console.warn('[spotifyAuth] failed to delete stored tokens:', err);
  }
}

export async function isSpotifyConnected(): Promise<boolean> {
  const tokens = await getStoredSpotifyTokens();
  return tokens !== null && Boolean(tokens.refreshToken);
}

export interface SpotifyAccountSummary {
  displayName?: string;
  product?: string;
  userEmail?: string;
}

// The summary is re-read on every Music-tab mount and Spotify tab
// switch; each read was a /me round-trip in the tab-open path. The
// profile (name/tier) changes rarely — cache it for 5 minutes, and
// invalidate on connect/disconnect via clearSpotifyTokens below.
let summaryCache: { value: SpotifyAccountSummary | null; atMs: number } | null = null;
const SUMMARY_CACHE_TTL_MS = 5 * 60 * 1000;

export async function getSpotifyAccountSummary(): Promise<SpotifyAccountSummary | null> {
  if (summaryCache && Date.now() - summaryCache.atMs < SUMMARY_CACHE_TTL_MS) {
    return summaryCache.value;
  }
  const tokens = await getStoredSpotifyTokens();
  if (!tokens || !tokens.refreshToken) {
    summaryCache = { value: null, atMs: Date.now() };
    return null;
  }
  // The stored tier is only ever written at connect time and can be
  // wrong (older builds defaulted it to 'free' whenever the profile
  // fetch failed). Re-read the profile so a wrong stored value
  // self-heals instead of following the account forever; fall back to
  // the stored values when the fetch fails.
  const refreshed = await refreshSpotifyProfile();
  const value = refreshed ?? {
    displayName: tokens.displayName,
    product: tokens.product,
    userEmail: tokens.userEmail,
  };
  // Only cache a profile Spotify actually confirmed; a fallback to
  // stored values after a failed fetch must re-check next time so a
  // wrong stored tier still self-heals promptly.
  if (refreshed) summaryCache = { value, atMs: Date.now() };
  return value;
}

/**
 * Re-fetch /me through the retrying API helper and merge the profile
 * (product tier, display name, email) into the stored tokens. Returns
 * null without touching storage when the fetch fails — an unknown tier
 * must stay unknown, never silently become 'free'.
 */
export async function refreshSpotifyProfile(): Promise<SpotifyAccountSummary | null> {
  const tokens = await getStoredSpotifyTokens();
  if (!tokens?.refreshToken) return null;
  try {
    const res = await spotifyApiFetch('/me');
    if (!res) return null;
    if (!res.ok) {
      // Log Spotify's own words, not just the status: the message is
      // what distinguishes "account not on the dashboard allowlist"
      // from every other 403.
      const bodyText = await res.text().catch(() => '');
      let serverMessage = bodyText.slice(0, 200);
      try {
        serverMessage = JSON.parse(bodyText)?.error?.message || serverMessage;
      } catch {}
      console.warn('[spotifyAuth] /me refresh refused:', res.status, serverMessage);
      return null;
    }
    const profile = await res.json();
    // Read again: the call above may have refreshed the tokens (Spotify
    // then retires the old refresh token), or the driver disconnected.
    const current = await getStoredSpotifyTokens();
    if (!current?.refreshToken) return null;
    const updated: SpotifyTokens = {
      ...current,
      product: profile.product || current.product,
      // Email scope no longer requested; drop any previously stored
      // address instead of persisting it indefinitely.
      userEmail: undefined,
      displayName: profile.display_name || current.displayName,
    };
    await saveSpotifyTokens(updated);
    return {
      displayName: updated.displayName,
      product: updated.product,
      userEmail: updated.userEmail,
    };
  } catch (err) {
    console.warn('[spotifyAuth] profile refresh failed:', err);
    return null;
  }
}

/**
 * Authenticated Spotify Web API GET with one 401 retry: a stored token
 * can be revoked (password change, access revoked in Spotify settings)
 * while its local expiry still looks valid, and the plain getter returns
 * it as-is. Every Spotify read should go through here so a stale token
 * self-heals via a forced refresh instead of surfacing as "no results".
 */
export async function spotifyApiFetch(path: string): Promise<Response | null> {
  let token = await getValidSpotifyAccessToken();
  if (!token) return null;
  // Timeout-bounded + one retry on network/5xx (PR #35): these GETs
  // previously had no timeout at all, so a stalled connection hung
  // the Spotify tab's top-tracks load indefinitely.
  const attempt = (t: string) =>
    fetchWithTimeoutRetry(
      `https://api.spotify.com/v1${path}`,
      { headers: { Authorization: `Bearer ${t}` } },
      { timeoutMs: 6000, retries: 1 }
    );
  let res = await attempt(token);
  if (res.status === 401) {
    token = await getValidSpotifyAccessToken(true);
    if (!token) return null;
    res = await attempt(token);
  }
  return res;
}

// ── Silent Token Refresh ──────────────────────────────────────────────────────

export async function getValidSpotifyAccessToken(forceRefresh = false): Promise<string | null> {
  const tokens = await getStoredSpotifyTokens();
  if (!tokens || !tokens.refreshToken) return null;

  // 5 minute safety threshold before expiry. forceRefresh exists for the
  // 401-retry path: a revoked-but-unexpired token otherwise gets returned
  // unchanged and the retry fails identically, forever.
  const isExpired = Date.now() >= tokens.expiresAt - 5 * 60 * 1000;
  if (!forceRefresh && !isExpired && tokens.accessToken) {
    return tokens.accessToken;
  }

  // De-duplicate concurrent refresh requests
  if (refreshPromise) {
    return refreshPromise;
  }

  refreshPromise = (async () => {
    // Race guard: this refresh belongs to the tokens it started with.
    // A reconnect can replace the stored tokens while the network call
    // is in flight; the completion must then be a NO-OP instead of
    // overwriting the fresh tokens with the old account's (or wiping
    // them via the revoked-token clear below).
    const startRefreshToken = tokens.refreshToken;
    const tokensStillCurrent = async (): Promise<boolean> => {
      const now = await getStoredSpotifyTokens();
      return now?.refreshToken === startRefreshToken;
    };
    try {
      // Bounded: this fetch previously had no timeout at all, and the
      // shared refreshPromise meant one stalled refresh wedged every
      // later Spotify call on the same zombie promise.
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      let response: Response;
      try {
        response = await fetch(discovery.tokenEndpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: tokens.refreshToken,
            client_id: SPOTIFY_CLIENT_ID,
          }).toString(),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeout);
      }

      if (!response.ok) {
        console.warn(`[spotifyAuth] token refresh failed with status ${response.status}`);
        if (response.status === 400 || response.status === 401) {
          // Token revoked or invalid — clear only if these are still
          // the stored tokens (see the race guard above).
          if (await tokensStillCurrent()) {
            await clearSpotifyTokens();
          }
          return null;
        }
        return tokens.accessToken; // Fallback to current token if temporary network glitch
      }

      const data = await response.json();
      if (!(await tokensStillCurrent())) {
        const now = await getStoredSpotifyTokens();
        return now?.accessToken ?? null;
      }
      const updated: SpotifyTokens = {
        ...tokens,
        accessToken: data.access_token,
        refreshToken: data.refresh_token || tokens.refreshToken,
        expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
        scope: data.scope || tokens.scope,
      };

      await saveSpotifyTokens(updated);
      return updated.accessToken;
    } catch (err) {
      console.warn('[spotifyAuth] token refresh error:', err);
      // No signal is not a sign-out: use the token while it is valid.
      return !forceRefresh && Date.now() < tokens.expiresAt ? tokens.accessToken : null;
    } finally {
      refreshPromise = null;
    }
  })();

  return refreshPromise;
}

// ── Interactive Login Flow ────────────────────────────────────────────────────

export async function connectSpotify(): Promise<{
  success: boolean;
  product?: string;
  error?: string;
}> {
  try {
    const redirectUri = makeRedirectUri({
      scheme: 'paralleldrive',
      path: 'spotify-callback',
    });

    const request = new AuthRequest({
      responseType: ResponseType.Code,
      clientId: SPOTIFY_CLIENT_ID,
      scopes: SPOTIFY_SCOPES,
      redirectUri,
      usePKCE: true,
    });

    const result = await request.promptAsync(discovery);

    if (result.type !== 'success' || !result.params?.code) {
      if (result.type === 'cancel' || result.type === 'dismiss') {
        return { success: false };
      }
      return {
        success: false,
        error: (result as any).error?.message || 'Authentication failed',
      };
    }

    const tokenResult = await exchangeCodeAsync(
      {
        clientId: SPOTIFY_CLIENT_ID,
        code: result.params.code,
        redirectUri,
        extraParams: {
          code_verifier: request.codeVerifier || '',
        },
      },
      discovery
    );

    const tokens: SpotifyTokens = {
      accessToken: tokenResult.accessToken,
      refreshToken: tokenResult.refreshToken || '',
      expiresAt: Date.now() + (tokenResult.expiresIn ?? 3600) * 1000,
      scope: tokenResult.scope || SPOTIFY_SCOPES.join(' '),
      clientId: SPOTIFY_CLIENT_ID,
    };

    await saveSpotifyTokens(tokens);

    // Fetch the profile AFTER the tokens are stored, through the
    // retrying API helper, and let only a successful response set the
    // tier. The old code fetched /me once with the raw exchange token
    // and defaulted product to 'free' on ANY failure — a Premium
    // account whose /me call hiccuped (or was refused) was branded
    // free permanently, which also disabled Spotify Connect for it.
    // Unknown now stays unknown (undefined), and
    // getSpotifyAccountSummary re-checks on later visits.
    const profile = await refreshSpotifyProfile();

    return {
      success: true,
      product: profile?.product,
    };
  } catch (err) {
    console.error('[spotifyAuth] connectSpotify failed:', err);
    return {
      success: false,
      error: (err as Error)?.message || 'Spotify login failed',
    };
  }
}
