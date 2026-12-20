import { createClient } from '@supabase/supabase-js';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import {
  isDefinitiveAuthFailure,
  mayMintIdentity,
  withTimeout,
  type TokenResolution,
} from './authIdentity';

const supabaseUrl: string = process.env.EXPO_PUBLIC_SUPABASE_URL ?? '';
const supabaseAnonKey: string =
  process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY ??
  process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY ?? '';

if (!supabaseUrl || !supabaseAnonKey) {
  console.warn(
    '[supabase] Missing env vars. Set EXPO_PUBLIC_SUPABASE_URL and EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY in .env'
  );
}

/**
 * Supabase auth storage backed by the OS keystore (expo-secure-store)
 * instead of plaintext AsyncStorage: the stored value includes the
 * refresh token, and AsyncStorage is readable on rooted/extracted
 * devices. SecureStore caps values at ~2KB, so the session JSON is
 * chunked. Reads fall back to the legacy AsyncStorage copy once and
 * migrate it, so existing installs are not signed out by the switch.
 */
const SECURE_CHUNK_SIZE = 1600;
const secureAuthStorage = {
  getItem: async (key: string): Promise<string | null> => {
    try {
      const countRaw = await SecureStore.getItemAsync(`${key}__chunks`);
      if (countRaw) {
        const count = parseInt(countRaw, 10);
        // Chunks are independent keystore reads — fetch them in
        // parallel. The old sequential loop paid one native round-trip
        // per ~1600 chars on EVERY getSession() (app start, and every
        // authFetch via getAccessToken), stacking up to a visible
        // slice of the startup wait.
        const parts = await Promise.all(
          Array.from({ length: count }, (_, i) =>
            SecureStore.getItemAsync(`${key}__${i}`)
          )
        );
        if (parts.some((part) => part == null)) return null;
        return parts.join('');
      }
      const legacy = await AsyncStorage.getItem(key);
      if (legacy) {
        await secureAuthStorage.setItem(key, legacy);
        await AsyncStorage.removeItem(key).catch(() => {});
        return legacy;
      }
      return null;
    } catch {
      return null;
    }
  },
  setItem: async (key: string, value: string): Promise<void> => {
    try {
      const prevRaw = await SecureStore.getItemAsync(`${key}__chunks`);
      const prevCount = prevRaw ? parseInt(prevRaw, 10) : 0;
      const chunks: string[] = [];
      for (let i = 0; i < value.length; i += SECURE_CHUNK_SIZE) {
        chunks.push(value.slice(i, i + SECURE_CHUNK_SIZE));
      }
      for (let i = 0; i < chunks.length; i++) {
        await SecureStore.setItemAsync(`${key}__${i}`, chunks[i]);
      }
      await SecureStore.setItemAsync(`${key}__chunks`, String(chunks.length));
      for (let i = chunks.length; i < prevCount; i++) {
        await SecureStore.deleteItemAsync(`${key}__${i}`);
      }
    } catch (err) {
      console.warn('[supabase] secure storage write failed:', err);
    }
  },
  removeItem: async (key: string): Promise<void> => {
    try {
      const countRaw = await SecureStore.getItemAsync(`${key}__chunks`);
      const count = countRaw ? parseInt(countRaw, 10) : 0;
      for (let i = 0; i < count; i++) {
        await SecureStore.deleteItemAsync(`${key}__${i}`);
      }
      await SecureStore.deleteItemAsync(`${key}__chunks`);
    } catch {}
    await AsyncStorage.removeItem(key).catch(() => {});
  },
};

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  auth: {
    storage: secureAuthStorage,
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: false, // Required for React Native — no URL scheme
  },
});

function resolveApiUrl(raw?: string): string {
  const trimmed = raw?.trim().replace(/\/+$/, '');
  if (trimmed && trimmed.length > 0) {
    if (
      !__DEV__ &&
      (trimmed.includes('localhost') ||
        trimmed.includes('127.0.0.1') ||
        trimmed.includes('10.0.2.2'))
    ) {
      console.warn(
        '[API_URL] Insecure local address in release build. Forcing production HTTPS target.'
      );
      return 'https://parallel-drive-new.vercel.app';
    }
    return trimmed;
  }
  return 'https://parallel-drive-new.vercel.app';
}

export const API_URL: string = resolveApiUrl(process.env.EXPO_PUBLIC_API_URL);

/**
 * In-memory access-token memo. getAccessToken() used to reassemble the
 * whole session from the keystore on EVERY call — and authFetch calls
 * it for every backend request (create drive, trending, heartbeats…),
 * so the keystore tax was paid again and again inside user-visible
 * waits. A memoised token with >90s of life left is returned as-is;
 * anything fresher-needed falls through to the real session read.
 */
let tokenMemo: { token: string; expiresAtMs: number } | null = null;

export function clearAccessTokenMemo(): void {
  tokenMemo = null;
}

function memoizeToken(token: string | null | undefined, expiresAtSec?: number): string | null {
  if (!token) return null;
  tokenMemo = {
    token,
    expiresAtMs: expiresAtSec ? expiresAtSec * 1000 : Date.now() + 10 * 60 * 1000,
  };
  return token;
}

/** Bound on each auth round-trip (refresh / anonymous sign-in). */
const AUTH_CALL_TIMEOUT_MS = 6_000;

/**
 * Resolve the access token WITHOUT ever replacing the identity on a
 * transient failure (see authIdentity.ts). Refresh is attempted when
 * the token is within 60s of expiry; a refresh that fails for a
 * network reason keeps the current token while it is still valid.
 */
async function resolveAccessToken(): Promise<TokenResolution> {
  if (tokenMemo && tokenMemo.expiresAtMs > Date.now() + 90_000) {
    return { kind: 'token', token: tokenMemo.token };
  }
  try {
    // 4s guard against stale storage locks. A stall is TRANSIENT —
    // it used to read as "no session" and mint a new identity.
    const result = await withTimeout(supabase.auth.getSession(), 4000, 'timeout' as const);
    if (result === 'timeout') return { kind: 'transient' };
    const session = result?.data?.session;
    if (!session) return { kind: 'no_session' };

    if (session.expires_at && session.expires_at * 1000 < Date.now() + 60_000) {
      const refreshRes = await withTimeout(
        supabase.auth.refreshSession(),
        AUTH_CALL_TIMEOUT_MS,
        null
      );
      const fresh = refreshRes?.data?.session;
      if (fresh?.access_token) {
        return { kind: 'token', token: memoizeToken(fresh.access_token, fresh.expires_at)! };
      }
      if (refreshRes && isDefinitiveAuthFailure(refreshRes.error)) {
        return { kind: 'identity_lost' };
      }
      // Transient refresh failure: the current token is still usable
      // until it actually expires (refresh is attempted 60s early).
      if (session.expires_at * 1000 > Date.now()) {
        return { kind: 'token', token: session.access_token };
      }
      return { kind: 'transient' };
    }

    return { kind: 'token', token: memoizeToken(session.access_token, session.expires_at)! };
  } catch (err) {
    console.warn('[supabaseClient] getAccessToken error:', err);
    return { kind: 'transient' };
  }
}

/**
 * Get the current Supabase access token for backend API auth, or
 * null when none is available right now. Never mints an identity.
 */
export async function getAccessToken(): Promise<string | null> {
  const resolution = await resolveAccessToken();
  return resolution.kind === 'token' ? resolution.token : null;
}

/**
 * Mint a new anonymous identity — ONLY for no_session/identity_lost
 * (authIdentity.mayMintIdentity). Local sign-out first so a dead
 * refresh token is not re-sent; bounded so a dead link cannot hang.
 */
async function mintAnonymousIdentity(clearExisting: boolean): Promise<string | null> {
  clearAccessTokenMemo();
  if (clearExisting) {
    await withTimeout(supabase.auth.signOut({ scope: 'local' }), AUTH_CALL_TIMEOUT_MS, null);
  }
  const anon = await withTimeout(supabase.auth.signInAnonymously(), AUTH_CALL_TIMEOUT_MS, null);
  const session = anon?.data?.session;
  return session?.access_token ? memoizeToken(session.access_token, session.expires_at) : null;
}

/**
 * Authenticated fetch wrapper — automatically attaches the Supabase JWT.
 * Resilient against expired or locked sessions:
 * - If token is missing/stale, provisions a fresh anonymous session.
 * - If 401 occurs, silently clears stale auth and retries once with a fresh token.
 * - Handles AbortController timeouts with user-friendly error messages.
 */
export async function authFetch(
  path: string,
  options: RequestInit & { timeoutMs?: number } = {}
): Promise<Response> {
  const { timeoutMs: callerTimeoutMs, ...fetchOptions } = options as RequestInit & { timeoutMs?: number };
  options = fetchOptions;
  const resolution = await resolveAccessToken();
  let token: string | null = resolution.kind === 'token' ? resolution.token : null;
  // A new identity only when none exists or the old one is
  // unrecoverable — never on a transient miss (authIdentity.ts).
  if (!token && mayMintIdentity(resolution)) {
    try {
      token = await mintAnonymousIdentity(resolution.kind === 'identity_lost');
    } catch (e) {
      console.warn('[authFetch] anonymous sign-in error:', e);
    }
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string>),
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const controller = new AbortController();
  // 12-second default (PR #40, was 30s): on a dead link a 30s
  // promise stacks behind every heartbeat/search/join and the UI
  // reads as frozen. Callers on latency-critical paths pass less.
  // PR #35: combine the caller signal WITH the timeout — previously
  // `options.signal ?? controller.signal` meant any caller passing a
  // cancellation signal (every search) silently lost the timeout and
  // could hang forever on a stalled connection.
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, callerTimeoutMs ?? 12_000);
  const callerSignal = options.signal;
  const onCallerAbort = () => controller.abort();
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort();
    else callerSignal.addEventListener?.('abort', onCallerAbort);
  }

  try {
    const res = await fetch(`${API_URL}${path}`, {
      ...options,
      headers,
      signal: controller.signal,
    });

    // 401: the token was rejected (expired, or the phone clock is
    // skewed so a memoised token looked fresh). Refresh FIRST — same
    // identity, same drive membership, same Pro purchase. Only a
    // definitive refresh-token rejection mints a new identity; the
    // old path signed out and minted one on every 401.
    if (res.status === 401 && !path.includes('/auth/')) {
      console.warn('[authFetch] 401 received. Refreshing session and retrying once...');
      clearAccessTokenMemo();
      try {
        const refreshRes = await withTimeout(
          supabase.auth.refreshSession(),
          AUTH_CALL_TIMEOUT_MS,
          null
        );
        let freshToken: string | null | undefined = refreshRes?.data?.session?.access_token;
        if (freshToken) {
          memoizeToken(freshToken, refreshRes?.data?.session?.expires_at);
        } else if (refreshRes && isDefinitiveAuthFailure(refreshRes.error)) {
          freshToken = await mintAnonymousIdentity(true);
        }
        if (freshToken) {
          headers['Authorization'] = `Bearer ${freshToken}`;
          const retryController = new AbortController();
          const retryTimeout = setTimeout(() => retryController.abort(), 10_000);
          const onRetryCallerAbort = () => retryController.abort();
          if (callerSignal && !callerSignal.aborted) {
            callerSignal.addEventListener?.('abort', onRetryCallerAbort);
          }
          try {
            return await fetch(`${API_URL}${path}`, {
              ...options,
              headers,
              signal: retryController.signal,
            });
          } finally {
            clearTimeout(retryTimeout);
            callerSignal?.removeEventListener?.('abort', onRetryCallerAbort);
          }
        }
      } catch (retryErr) {
        console.warn('[authFetch] retry after 401 failed:', retryErr);
      }
    }

    // 503 AUTH_UNAVAILABLE: requireAuth rejected before the route
    // handler ran, so NO side effect happened — retrying once is
    // safe even for POST /sessions/create (no duplicate session).
    // This is the cold-start case: first tap used to fail with
    // 'Auth verification unavailable', second tap succeeded.
    if (res.status === 503 && !callerSignal?.aborted) {
      const code = await res
        .clone()
        .json()
        .then((b: any) => b?.code)
        .catch(() => null);
      if (code === 'AUTH_UNAVAILABLE') {
        await new Promise((r) => setTimeout(r, 400));
        if (!callerSignal?.aborted) {
          const retryController = new AbortController();
          const retryTimeout = setTimeout(() => retryController.abort(), 10_000);
          const onRetryCallerAbort = () => retryController.abort();
          callerSignal?.addEventListener?.('abort', onRetryCallerAbort);
          try {
            return await fetch(`${API_URL}${path}`, {
              ...options,
              headers,
              signal: retryController.signal,
            });
          } finally {
            clearTimeout(retryTimeout);
            callerSignal?.removeEventListener?.('abort', onRetryCallerAbort);
          }
        }
      }
    }

    return res;
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      // Caller cancellation propagates as AbortError (search
      // superseded); only our own timeout becomes the timeout error.
      if (callerSignal?.aborted && !timedOut) throw err;
      throw new Error('Connection timed out. Please check your network and try again.');
    }
    throw err;
  } finally {
    clearTimeout(timeout);
    callerSignal?.removeEventListener?.('abort', onCallerAbort);
  }
}

let warmUpPromise: Promise<void> | null = null;
let lastWarmUpAt = 0;
const WARM_UP_FRESH_MS = 75_000;

/**
 * Non-blocking warm-up for Supabase anonymous auth & the Vercel
 * backend function. Called on Home/Setup/Destination mounts so the
 * function is awake when the user taps "Start driving". Freshness-
 * windowed, not one-shot: the old version warmed once per app process
 * (potentially minutes before the tap), and Vercel recycles idle
 * instances in that gap — the warm-up now re-fires if the last one is
 * older than ~75s.
 */
export function warmUpBackendAndAuth(): void {
  if (warmUpPromise) return;
  if (Date.now() - lastWarmUpAt < WARM_UP_FRESH_MS) return;
  warmUpPromise = (async () => {
    try {
      // Never mint over an existing identity on a transient miss.
      const resolution = await resolveAccessToken();
      if (mayMintIdentity(resolution)) {
        await mintAnonymousIdentity(resolution.kind === 'identity_lost');
      }
      await fetch(`${API_URL}/health`, {
        signal: AbortSignal.timeout ? AbortSignal.timeout(6000) : undefined,
      }).catch(() => {});
      lastWarmUpAt = Date.now();
    } catch {
      // A failed warm-up simply leaves lastWarmUpAt stale, so the next
      // call retries.
    } finally {
      warmUpPromise = null;
    }
  })();
}
