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

WebBrowser.maybeCompleteAuthSession();

const SPOTIFY_CLIENT_ID =
  process.env.EXPO_PUBLIC_SPOTIFY_CLIENT_ID || 'f4789b80cc8a41db818e320504bace91';
const SPOTIFY_STORAGE_KEY = 'parallel_drive_spotify_tokens';

const SPOTIFY_SCOPES = [
  'user-read-playback-state',
  'user-modify-playback-state',
  'user-read-currently-playing',
  'user-read-private',
  'user-read-email',
  // Powers the Spotify tab's default list ("Your top tracks"). Tokens
  // granted before this scope existed simply lack it — the tab detects
  // that and offers a one-tap reconnect instead of failing.
  'user-top-read',
];

const discovery = {
  authorizationEndpoint: 'https://accounts.spotify.com/authorize',
  tokenEndpoint: 'https://accounts.spotify.com/api/token',
};

export interface SpotifyTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number; // Unix timestamp in ms
  scope: string;
  userEmail?: string;
  displayName?: string;
  product?: string; // 'premium' | 'free' | 'open'
}

let memoryTokens: SpotifyTokens | null = null;
let refreshPromise: Promise<string | null> | null = null;

// ── Secure Storage Operations ─────────────────────────────────────────────────

export async function getStoredSpotifyTokens(): Promise<SpotifyTokens | null> {
  if (memoryTokens) return memoryTokens;
  try {
    const raw = await SecureStore.getItemAsync(SPOTIFY_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SpotifyTokens;
    memoryTokens = parsed;
    return parsed;
  } catch (err) {
    console.warn('[spotifyAuth] failed to read stored tokens:', err);
    return null;
  }
}

export async function saveSpotifyTokens(tokens: SpotifyTokens): Promise<void> {
  memoryTokens = tokens;
  try {
    await SecureStore.setItemAsync(SPOTIFY_STORAGE_KEY, JSON.stringify(tokens));
  } catch (err) {
    console.warn('[spotifyAuth] failed to save tokens to secure store:', err);
  }
}

export async function clearSpotifyTokens(): Promise<void> {
  memoryTokens = null;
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

export async function getSpotifyAccountSummary(): Promise<SpotifyAccountSummary | null> {
  const tokens = await getStoredSpotifyTokens();
  if (!tokens || !tokens.refreshToken) return null;
  return {
    displayName: tokens.displayName,
    product: tokens.product,
    userEmail: tokens.userEmail,
  };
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
  let res = await fetch(`https://api.spotify.com/v1${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status === 401) {
    token = await getValidSpotifyAccessToken(true);
    if (!token) return null;
    res = await fetch(`https://api.spotify.com/v1${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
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
    try {
      const response = await fetch(discovery.tokenEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tokens.refreshToken,
          client_id: SPOTIFY_CLIENT_ID,
        }).toString(),
      });

      if (!response.ok) {
        console.warn(`[spotifyAuth] token refresh failed with status ${response.status}`);
        if (response.status === 400 || response.status === 401) {
          // Token revoked or invalid
          await clearSpotifyTokens();
          return null;
        }
        return tokens.accessToken; // Fallback to current token if temporary network glitch
      }

      const data = await response.json();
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
      return null;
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

    // Fetch user profile to detect Premium vs Free
    let product = 'free';
    let userEmail = '';
    let displayName = '';

    try {
      const profileRes = await fetch('https://api.spotify.com/v1/me', {
        headers: {
          Authorization: `Bearer ${tokenResult.accessToken}`,
        },
      });
      if (profileRes.ok) {
        const profile = await profileRes.json();
        product = profile.product || 'free';
        userEmail = profile.email || '';
        displayName = profile.display_name || '';
      }
    } catch (profileErr) {
      console.warn('[spotifyAuth] could not fetch user profile:', profileErr);
    }

    const tokens: SpotifyTokens = {
      accessToken: tokenResult.accessToken,
      refreshToken: tokenResult.refreshToken || '',
      expiresAt: Date.now() + (tokenResult.expiresIn ?? 3600) * 1000,
      scope: tokenResult.scope || SPOTIFY_SCOPES.join(' '),
      product,
      userEmail,
      displayName,
    };

    await saveSpotifyTokens(tokens);

    return {
      success: true,
      product,
    };
  } catch (err) {
    console.error('[spotifyAuth] connectSpotify failed:', err);
    return {
      success: false,
      error: (err as Error)?.message || 'Spotify login failed',
    };
  }
}
