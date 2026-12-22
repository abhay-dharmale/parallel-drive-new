import { createClient } from '@supabase/supabase-js';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import {
  isDefinitiveAuthFailure,
  mayMintIdentity,
  withTimeout,
  type TokenResolution,
} from './authIdentity';
import {
  AUTH_UNAVAILABLE_BACKOFF_MS,
  REQUEST_TIMEOUT_MS,
  TIMEOUT_MESSAGE,
  nextRetryAction,
  requestDeadline,
  retryTimeoutMs,
} from './requestRetry';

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
 * - 401: refreshes the session (same identity) and retries once.
 * - 503 AUTH_UNAVAILABLE: retries once after a short backoff.
 * Both retries can happen in either order, all inside one overall
 * deadline (requestRetry.ts). Our own timeout surfaces as
 * TIMEOUT_MESSAGE; caller cancellation propagates as AbortError.
 */
export async function authFetch(
  path: string,
  options: RequestInit & { timeoutMs?: number } = {}
): Promise<Response> {
  const { timeoutMs: callerTimeoutMs, ...fetchOptions } = options as RequestInit & { timeoutMs?: number };
  options = fetchOptions;
  const startedAt = Date.now();
  // 12-second default (PR #40, was 30s): on a dead link a 30s
  // promise stacks behind every heartbeat/search/join and the UI
  // reads as frozen. Callers on latency-critical paths pass less.
  const firstAttemptMs = callerTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const deadline = requestDeadline(startedAt, firstAttemptMs);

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

  // PR #35: combine the caller signal WITH the timeout — a caller
  // passing a cancellation signal (every search) must not lose the
  // timeout and hang forever on a stalled connection.
  const callerSignal = options.signal;
  const attempt = async (ms: number): Promise<Response> => {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, ms);
    const onCallerAbort = () => controller.abort();
    if (callerSignal) {
      if (callerSignal.aborted) controller.abort();
      else callerSignal.addEventListener?.('abort', onCallerAbort);
    }
    try {
      return await fetch(`${API_URL}${path}`, {
        ...options,
        headers: { ...headers },
        signal: controller.signal,
      });
    } catch (err: any) {
      if (err?.name === 'AbortError' && timedOut) throw new Error(TIMEOUT_MESSAGE);
      throw err;
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener?.('abort', onCallerAbort);
    }
  };

  // A retry that fails outright (timeout, dropped link) returns the
  // last real server response instead — the caller already knows how
  // to show a 401/503. Caller cancellation still propagates.
  const retryOr = async (prev: Response, ms: number): Promise<Response> => {
    try {
      return await attempt(ms);
    } catch (err) {
      if (callerSignal?.aborted) throw err;
      console.warn('[authFetch] retry failed:', (err as Error)?.message);
      return prev;
    }
  };

  // Token resolution already spent part of the deadline; cap the
  // first attempt so the whole call stays inside it.
  let res = await attempt(Math.max(1, Math.min(firstAttemptMs, deadline - Date.now())));
  let refreshed = false;
  let retriedUnavailable = false;
  const isAuthPath = path.includes('/auth/');

  for (;;) {
    if (callerSignal?.aborted) return res;
    let code: string | null = null;
    if (res.status === 503) {
      code = await res
        .clone()
        .json()
        .then((b: any) => (typeof b?.code === 'string' ? b.code : null))
        .catch(() => null);
    }
    const action = nextRetryAction({ status: res.status, code, refreshed, retriedUnavailable, isAuthPath });
    if (action === 'done') return res;

    if (action === 'refresh_auth') {
      // 401: the token was rejected (expired, or the phone clock is
      // skewed so a memoised token looked fresh). Refresh FIRST — same
      // identity, same drive membership, same Pro purchase. Only a
      // definitive refresh-token rejection mints a new identity.
      refreshed = true;
      console.warn('[authFetch] 401 received. Refreshing session and retrying once...');
      clearAccessTokenMemo();
      let freshToken: string | null | undefined;
      try {
        const refreshRes = await withTimeout(
          supabase.auth.refreshSession(),
          AUTH_CALL_TIMEOUT_MS,
          null
        );
        freshToken = refreshRes?.data?.session?.access_token;
        if (freshToken) {
          memoizeToken(freshToken, refreshRes?.data?.session?.expires_at);
        } else if (refreshRes && isDefinitiveAuthFailure(refreshRes.error)) {
          freshToken = await mintAnonymousIdentity(true);
        }
      } catch (refreshErr) {
        console.warn('[authFetch] session refresh after 401 failed:', refreshErr);
      }
      if (!freshToken) return res;
      headers['Authorization'] = `Bearer ${freshToken}`;
      const ms = retryTimeoutMs(deadline, Date.now());
      if (ms === null) return res;
      res = await retryOr(res, ms);
      continue;
    }

    // 503 AUTH_UNAVAILABLE: requireAuth rejected before the route
    // handler ran, so NO side effect happened — retrying once is
    // safe even for POST /sessions/create (no duplicate session).
    // This is the cold-start case: first tap used to fail with
    // 'Auth verification unavailable', second tap succeeded.
    retriedUnavailable = true;
    const ms = retryTimeoutMs(deadline, Date.now(), AUTH_UNAVAILABLE_BACKOFF_MS);
    if (ms === null) return res;
    await new Promise((r) => setTimeout(r, AUTH_UNAVAILABLE_BACKOFF_MS));
    if (callerSignal?.aborted) return res;
    res = await retryOr(res, ms);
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
