import { createClient, type Session } from '@supabase/supabase-js';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import {
  isDefinitiveAuthFailure,
  mayMintIdentity,
  withTimeout,
  type AuthErrorLike,
  type TokenResolution,
} from './authIdentity';
import type { IdentityResolution } from './authBootstrap';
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

// Two slots, one pointer. A write fills the slot that is NOT live and
// then flips the pointer in a single keystore write, so a kill at any
// moment leaves either the old session or the new one — overwriting
// the live chunks in place could leave a mix that parses as nothing,
// which read as "no session" and cost the user their identity.
// Pointer `${key}__chunks`: "a:3" / "b:2"; a bare "3" is the older
// single-slot layout (chunks at `${key}__0`…), still readable.
type SecureSlot = 'a' | 'b' | 'legacy';
const MAX_SECURE_CHUNKS = 64;

function parsePointer(raw: string | null): { slot: SecureSlot; count: number } | null {
  const match = /^(?:([ab]):)?(\d{1,2})$/.exec(raw ?? '');
  if (!match) return null;
  return { slot: (match[1] as SecureSlot | undefined) ?? 'legacy', count: Number(match[2]) };
}

function chunkKey(key: string, slot: SecureSlot, index: number): string {
  return slot === 'legacy' ? `${key}__${index}` : `${key}__${slot}_${index}`;
}

async function deleteSlot(key: string, slot: SecureSlot, fromIndex = 0): Promise<void> {
  for (let i = fromIndex; i < MAX_SECURE_CHUNKS; i++) {
    if ((await SecureStore.getItemAsync(chunkKey(key, slot, i))) == null) return;
    await SecureStore.deleteItemAsync(chunkKey(key, slot, i));
  }
}

async function writeSecure(key: string, value: string): Promise<void> {
  const live = parsePointer(await SecureStore.getItemAsync(`${key}__chunks`));
  const next: SecureSlot = live?.slot === 'a' ? 'b' : 'a';
  const count = Math.ceil(value.length / SECURE_CHUNK_SIZE);
  for (let i = 0; i < count; i++) {
    await SecureStore.setItemAsync(
      chunkKey(key, next, i),
      value.slice(i * SECURE_CHUNK_SIZE, (i + 1) * SECURE_CHUNK_SIZE)
    );
  }
  await SecureStore.setItemAsync(`${key}__chunks`, `${next}:${count}`);
  // The new session is live from here; tidying up is best-effort.
  try {
    await deleteSlot(key, next, count);
    if (live) await deleteSlot(key, live.slot);
  } catch {
    // leftovers are overwritten or removed by a later write/sign-out
  }
}

/** Reads the stored value; THROWS when the keystore cannot answer. */
async function readSecure(key: string): Promise<string | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const pointer = parsePointer(await SecureStore.getItemAsync(`${key}__chunks`));
    if (!pointer) break;
    // Chunks are independent keystore reads — fetch them in parallel:
    // a sequential loop paid one native round-trip per ~1600 chars on
    // EVERY getSession().
    const parts = await Promise.all(
      Array.from({ length: pointer.count }, (_, i) =>
        SecureStore.getItemAsync(chunkKey(key, pointer.slot, i))
      )
    );
    if (parts.every((part) => part != null)) return parts.join('');
    // A concurrent write flipped the slot under us: read again.
  }
  const legacy = await AsyncStorage.getItem(key);
  if (!legacy) return null;
  try {
    await writeSecure(key, legacy);
    await AsyncStorage.removeItem(key);
  } catch (err) {
    // Keep the only readable copy; the next read retries the move.
    console.warn('[supabase] secure storage migration failed:', (err as Error)?.message);
  }
  return legacy;
}

// Writes are serialised so two of them can never fill the same slot.
let secureWriteChain: Promise<void> = Promise.resolve();
function serialiseWrite(op: () => Promise<void>): Promise<void> {
  const run = secureWriteChain.then(op, op);
  secureWriteChain = run.catch(() => {});
  return run;
}

export const secureAuthStorage = {
  getItem: async (key: string): Promise<string | null> => {
    try {
      return await readSecure(key);
    } catch {
      return null; // callers that must tell "empty" from "failed" use readStoredUserId
    }
  },
  setItem: (key: string, value: string): Promise<void> =>
    serialiseWrite(() => writeSecure(key, value)).catch((err) => {
      console.warn('[supabase] secure storage write failed:', (err as Error)?.message);
    }),
  removeItem: async (key: string): Promise<void> => {
    await serialiseWrite(async () => {
      await SecureStore.deleteItemAsync(`${key}__chunks`);
      for (const slot of ['a', 'b', 'legacy'] as const) await deleteSlot(key, slot);
    }).catch(() => {});
    await AsyncStorage.removeItem(key).catch(() => {});
  },
};

/**
 * auth-js deletes the stored session on any refresh error it does not
 * consider retryable, and it does not consider 429 or 500 retryable —
 * a rate limit or an auth-server fault then cost the user their
 * identity. Those answers say nothing about the refresh token, so
 * they are presented as 503, which auth-js retries and survives.
 */
async function authSafeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const res = await fetch(input as RequestInfo, init);
  const url = typeof input === 'string' ? input : (input as { url?: string })?.url ?? String(input);
  if (
    url.includes('/auth/v1/token') &&
    url.includes('grant_type=refresh_token') &&
    (res.status === 429 || res.status >= 500)
  ) {
    return new Response('{"message":"Auth temporarily unavailable"}', {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  return res;
}

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  auth: {
    storage: secureAuthStorage,
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: false, // Required for React Native — no URL scheme
  },
  global: { fetch: authSafeFetch },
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

// The memo follows the auth client: a refresh, sign-out or identity
// change made anywhere else can never leave a stale token here.
supabase.auth.onAuthStateChange((_event, session) => {
  clearAccessTokenMemo();
  if (session) memoizeToken(session.access_token, session.expires_at);
});

/** Bound on each auth round-trip (refresh / anonymous sign-in). */
const AUTH_CALL_TIMEOUT_MS = 6_000;

const STORED_READ_TIMEOUT_MS = 2_000;

/**
 * User id of the persisted session, read straight from storage: null
 * means there is none. THROWS when storage fails or stalls, so "could
 * not read" is never mistaken for "nobody is signed in".
 */
async function readStoredUserId(): Promise<string | null> {
  const storageKey = (supabase.auth as unknown as { storageKey: string }).storageKey;
  const raw = await Promise.race([
    readSecure(storageKey),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('auth storage read timed out')), STORED_READ_TIMEOUT_MS)
    ),
  ]);
  if (!raw) return null;
  try {
    const id = (JSON.parse(raw) as { user?: { id?: unknown } })?.user?.id;
    return typeof id === 'string' && id ? id : null;
  } catch {
    return null; // unparseable: nothing left to preserve
  }
}

/** What a null session really means (see authIdentity.ts). */
async function classifyMissingSession(
  error: AuthErrorLike | null | undefined
): Promise<
  { kind: 'no_session' } | { kind: 'identity_lost' } | { kind: 'transient'; userId: string | null }
> {
  if (isDefinitiveAuthFailure(error)) return { kind: 'identity_lost' };
  try {
    const userId = await readStoredUserId();
    return userId || error ? { kind: 'transient', userId } : { kind: 'no_session' };
  } catch {
    return { kind: 'transient', userId: null };
  }
}

/**
 * Who is this device? Used at app start. The stored user id answers
 * even when the token cannot be refreshed right now: the identity is
 * known, only the network is missing.
 */
export async function resolveIdentity(): Promise<IdentityResolution> {
  try {
    const result = await withTimeout(supabase.auth.getSession(), 4000, null);
    const user = result?.data?.session?.user;
    if (user?.id) return { kind: 'user', userId: user.id };
    if (!result) {
      const stored = await readStoredUserId();
      return stored ? { kind: 'user', userId: stored } : { kind: 'transient' };
    }
    const missing = await classifyMissingSession(result.error);
    if (missing.kind !== 'transient') return missing;
    return missing.userId ? { kind: 'user', userId: missing.userId } : { kind: 'transient' };
  } catch {
    return { kind: 'transient' };
  }
}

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
    if (!session) {
      const missing = await classifyMissingSession(result?.error);
      return missing.kind === 'transient' ? { kind: 'transient' } : missing;
    }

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

interface MintedIdentity {
  userId: string;
  token: string;
}

// One mint at a time, app-wide: start-up, warm-up and the first
// requests all notice the empty store together, and each used to sign
// in its own user. Held until the sign-in actually settles — a caller
// that gives up at 6s must not let the next one start a second.
let mintInFlight: Promise<MintedIdentity | null> | null = null;
const MINT_ABANDON_MS = 30_000;

/**
 * Mint a new anonymous identity — ONLY for no_session/identity_lost
 * (authIdentity.mayMintIdentity). Local sign-out first so a dead
 * refresh token is not re-sent; bounded so a dead link cannot hang.
 */
async function mintAnonymousIdentity(clearExisting: boolean): Promise<MintedIdentity | null> {
  if (!mintInFlight) {
    const flight = runMint(clearExisting)
      .catch(() => null)
      .finally(() => {
        if (mintInFlight === flight) mintInFlight = null;
      });
    mintInFlight = flight;
  }
  return withTimeout(mintInFlight, AUTH_CALL_TIMEOUT_MS, null);
}

async function runMint(clearExisting: boolean): Promise<MintedIdentity | null> {
  const toMinted = (session: Session | null | undefined): MintedIdentity | null =>
    session?.access_token && session.user?.id
      ? { userId: session.user.id, token: memoizeToken(session.access_token, session.expires_at)! }
      : null;
  // The caller's "no session" may predate a mint that just finished.
  const current = await withTimeout(supabase.auth.getSession(), 4000, null);
  const existing = toMinted(current?.data?.session);
  if (existing) return existing;
  clearAccessTokenMemo();
  if (clearExisting) {
    await withTimeout(supabase.auth.signOut({ scope: 'local' }), AUTH_CALL_TIMEOUT_MS, null);
  }
  const anon = await withTimeout(supabase.auth.signInAnonymously(), MINT_ABANDON_MS, null);
  return toMinted(anon?.data?.session);
}

/** Mint for start-up: resolves the new (or just-minted) user id. */
export async function mintIdentity(clearExisting: boolean): Promise<string | null> {
  return (await mintAnonymousIdentity(clearExisting))?.userId ?? null;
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
      token = (await mintAnonymousIdentity(resolution.kind === 'identity_lost'))?.token ?? null;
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
          freshToken = (await mintAnonymousIdentity(true))?.token;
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
