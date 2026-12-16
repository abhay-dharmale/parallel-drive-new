import { createClient } from '@supabase/supabase-js';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';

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

/**
 * Get the current Supabase access token for backend API auth.
 * Protected with a 4-second timeout to prevent deadlocks from stale AsyncStorage locks.
 * Returns null if not authenticated or if getSession hangs.
 */
export async function getAccessToken(): Promise<string | null> {
  if (tokenMemo && tokenMemo.expiresAtMs > Date.now() + 90_000) {
    return tokenMemo.token;
  }
  try {
    const sessionPromise = supabase.auth.getSession();
    const timeoutPromise = new Promise<{ data: { session: null } }>((resolve) =>
      setTimeout(() => resolve({ data: { session: null } }), 4000)
    );
    const result = await Promise.race([sessionPromise, timeoutPromise]);
    const session = result?.data?.session;
    if (!session) return null;

    // Proactively refresh if token has expired or is expiring within 60s
    if (session.expires_at && session.expires_at * 1000 < Date.now() + 60_000) {
      try {
        const refreshRes = await supabase.auth.refreshSession();
        if (refreshRes.data?.session?.access_token) {
          return memoizeToken(
            refreshRes.data.session.access_token,
            refreshRes.data.session.expires_at
          );
        }
      } catch {}
      try {
        const anonRes = await supabase.auth.signInAnonymously();
        return memoizeToken(
          anonRes.data?.session?.access_token,
          anonRes.data?.session?.expires_at
        );
      } catch {}
    }

    return memoizeToken(session.access_token, session.expires_at);
  } catch (err) {
    console.warn('[supabaseClient] getAccessToken error:', err);
    return null;
  }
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
  let token = await getAccessToken();

  // If no token, provision an anonymous session immediately with timeout protection
  if (!token) {
    try {
      const anonPromise = supabase.auth.signInAnonymously();
      const timeoutPromise = new Promise<{ data: { session: null } }>((resolve) =>
        setTimeout(() => resolve({ data: { session: null } }), 4000)
      );
      const result = await Promise.race([anonPromise, timeoutPromise]);
      token = (result as any)?.data?.session?.access_token ?? null;
    } catch (e) {
      console.warn('[authFetch] fallback signInAnonymously error:', e);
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

    // If 401 Unauthorized, token is expired/invalid. Re-authenticate anonymously and retry once with fresh timeout.
    if (res.status === 401 && !path.includes('/auth/')) {
      console.warn('[authFetch] 401 received. Provisioning fresh anonymous session and retrying...');
      clearAccessTokenMemo();
      try {
        await supabase.auth.signOut();
        const { data } = await supabase.auth.signInAnonymously();
        const freshToken = data?.session?.access_token;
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
      const existing = await getAccessToken();
      if (!existing) {
        await supabase.auth.signInAnonymously();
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
