import AsyncStorage from '@react-native-async-storage/async-storage';
import { JourneyIntent, parseJourneyIntent } from '../utils/partnerRoute';

export const ACTIVE_SESSION_STORAGE_KEY = '@parallel_drive_active_session_v1';

export interface PersistedSessionContext {
  version: 1;
  sessionId: string;
  role: 'creator' | 'partner';
  userId: string;
  createdAt: string;
}

/**
 * Persists minimal active session context to durable local storage.
 * The backend remains the source of truth for session lifecycle, music, and coordinates.
 */
export async function saveActiveSession(
  context: PersistedSessionContext
): Promise<boolean> {
  try {
    if (!context || !context.sessionId || !context.role || !context.userId) {
      console.warn('[sessionStorage] Refusing to persist invalid session context:', context);
      return false;
    }
    const payload: PersistedSessionContext = {
      version: 1,
      sessionId: context.sessionId,
      role: context.role,
      userId: context.userId,
      createdAt: context.createdAt || new Date().toISOString(),
    };
    await AsyncStorage.setItem(ACTIVE_SESSION_STORAGE_KEY, JSON.stringify(payload));
    return true;
  } catch (err) {
    console.error('[sessionStorage] Failed to save active session context:', err);
    return false;
  }
}

/**
 * Retrieves the currently persisted active session context, if any.
 * Returns null if no record exists or if the record schema is invalid.
 */
export async function getActiveSession(): Promise<PersistedSessionContext | null> {
  try {
    const raw = await AsyncStorage.getItem(ACTIVE_SESSION_STORAGE_KEY);
    if (!raw) return null;

    const parsed = JSON.parse(raw) as Partial<PersistedSessionContext>;
    if (
      parsed.version === 1 &&
      typeof parsed.sessionId === 'string' &&
      parsed.sessionId.length > 0 &&
      (parsed.role === 'creator' || parsed.role === 'partner') &&
      typeof parsed.userId === 'string' &&
      parsed.userId.length > 0
    ) {
      return parsed as PersistedSessionContext;
    }

    console.warn('[sessionStorage] Corrupted or unsupported session context found; purging.');
    await AsyncStorage.removeItem(ACTIVE_SESSION_STORAGE_KEY);
    return null;
  } catch (err) {
    console.error('[sessionStorage] Failed to read active session context:', err);
    return null;
  }
}

/**
 * Removes the persisted active session context from durable storage.
 * Called when a session ends, participant leaves, or session expires.
 *
 * With `expectedSessionId`, only clears when the stored context still
 * belongs to that drive (post-PR #45): end-drive cleanup runs in the
 * background after Home is shown, and must never wipe a NEW drive the
 * user started or joined in the meantime.
 */
export async function clearActiveSession(expectedSessionId?: string): Promise<void> {
  try {
    if (expectedSessionId) {
      // Scope BOTH keys: the active context may already be gone while
      // a NEW drive's journey intent is stored — wiping it would drop
      // that drive's meet/navigation restore state.
      const [raw, rawJourney] = await Promise.all([
        AsyncStorage.getItem(ACTIVE_SESSION_STORAGE_KEY),
        AsyncStorage.getItem(JOURNEY_INTENT_STORAGE_KEY),
      ]);
      if (shouldClearStoredSession(raw, expectedSessionId)) {
        await AsyncStorage.removeItem(ACTIVE_SESSION_STORAGE_KEY);
      }
      if (shouldClearStoredSession(rawJourney, expectedSessionId)) {
        await AsyncStorage.removeItem(JOURNEY_INTENT_STORAGE_KEY);
      }
      return;
    }
    await AsyncStorage.removeItem(ACTIVE_SESSION_STORAGE_KEY);
    await AsyncStorage.removeItem(JOURNEY_INTENT_STORAGE_KEY);
  } catch (err) {
    console.error('[sessionStorage] Failed to clear active session context:', err);
  }
}


/** Pure: may a scoped clear remove this stored context? */
export function shouldClearStoredSession(raw: string | null, expectedSessionId: string): boolean {
  if (!raw) return true;
  try {
    const parsed = JSON.parse(raw) as { sessionId?: unknown };
    // Unreadable/foreign-shaped context is garbage either way.
    if (typeof parsed?.sessionId !== 'string') return true;
    return parsed.sessionId === expectedSessionId;
  } catch {
    return true;
  }
}

// ── Pending end (post-PR #45) ───────────────────────────────────────
// End Drive returns to Home on the tap frame and sends PATCH /end in
// the background. If the app is killed in that window the request is
// lost: the server keeps the drive alive until expiry and the
// persisted context could even restore the drive on next launch. The
// marker is written on the tap and removed only once the server gives
// a terminal answer; launch recovery honours and re-sends it.
export const PENDING_END_STORAGE_KEY = '@parallel_drive_pending_end_v1';
/** Past this the server has expired the drive on its own. */
export const PENDING_END_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface PendingEnd {
  sessionId: string;
  endedAt: string;
}

/** Pure: parse a stored marker; null if absent, malformed or stale. */
export function parsePendingEnd(raw: string | null, nowMs: number): PendingEnd | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as Partial<PendingEnd>;
    if (typeof p?.sessionId !== 'string' || !p.sessionId) return null;
    if (typeof p.endedAt !== 'string') return null;
    const at = Date.parse(p.endedAt);
    // Future-dated beyond clock skew is corrupt: it would never age out.
    if (!Number.isFinite(at) || at - nowMs > 5 * 60 * 1000 || nowMs - at > PENDING_END_MAX_AGE_MS) return null;
    return { sessionId: p.sessionId, endedAt: p.endedAt };
  } catch {
    return null;
  }
}

/**
 * Pure: does this PATCH /end response settle the marker? 2xx (ended
 * or already ended), 403 (not a participant) and 404 (gone) are
 * final; 401/408/429/5xx and network failures retry next launch.
 */
export function isTerminalEndStatus(status: number): boolean {
  return (status >= 200 && status < 300) || status === 403 || status === 404 || status === 410;
}

export async function markPendingEnd(marker: PendingEnd): Promise<void> {
  try {
    await AsyncStorage.setItem(PENDING_END_STORAGE_KEY, JSON.stringify(marker));
  } catch {
    // Best-effort: without the marker the session still expires server-side.
  }
}

export async function getPendingEnd(): Promise<PendingEnd | null> {
  try {
    const raw = await AsyncStorage.getItem(PENDING_END_STORAGE_KEY);
    const marker = parsePendingEnd(raw, Date.now());
    if (raw && !marker) await AsyncStorage.removeItem(PENDING_END_STORAGE_KEY);
    return marker;
  } catch {
    return null;
  }
}

/** Clears the marker only if it is still the one for `sessionId`. */
export async function clearPendingEnd(sessionId: string): Promise<void> {
  try {
    const raw = await AsyncStorage.getItem(PENDING_END_STORAGE_KEY);
    const marker = parsePendingEnd(raw, Date.now());
    if (!raw || (marker && marker.sessionId !== sessionId)) return;
    await AsyncStorage.removeItem(PENDING_END_STORAGE_KEY);
  } catch {}
}

// ── Pending leave (group drives, Phase 2) ───────────────────────────
// Leaving a group drive returns Home on the tap frame and POSTs
// /leave in the background, exactly like end-drive. If the app is
// killed in that window the marker is honoured on next launch:
// recovery re-sends the leave and refuses to restore a drive the
// user already left, instead of leaving a ghost member (with a
// stale location row) on everyone else's roster until expiry.
export const PENDING_LEAVE_STORAGE_KEY = '@parallel_drive_pending_leave_v1';

export interface PendingLeave {
  sessionId: string;
  leftAt: string;
}

/** Pure: parse a stored leave marker; null if absent/malformed/stale. */
export function parsePendingLeave(
  raw: string | null,
  nowMs: number
): PendingLeave | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as Partial<PendingLeave>;
    if (typeof p?.sessionId !== 'string' || !p.sessionId) return null;
    if (typeof p.leftAt !== 'string') return null;
    const at = Date.parse(p.leftAt);
    if (
      !Number.isFinite(at) ||
      at - nowMs > 5 * 60 * 1000 ||
      nowMs - at > PENDING_END_MAX_AGE_MS
    ) {
      return null;
    }
    return { sessionId: p.sessionId, leftAt: p.leftAt };
  } catch {
    return null;
  }
}

export async function markPendingLeave(marker: PendingLeave): Promise<void> {
  try {
    await AsyncStorage.setItem(
      PENDING_LEAVE_STORAGE_KEY,
      JSON.stringify(marker)
    );
  } catch {
    // Best-effort: without the marker the roster row expires server-side.
  }
}

export async function getPendingLeave(): Promise<PendingLeave | null> {
  try {
    const raw = await AsyncStorage.getItem(PENDING_LEAVE_STORAGE_KEY);
    const marker = parsePendingLeave(raw, Date.now());
    if (raw && !marker) {
      await AsyncStorage.removeItem(PENDING_LEAVE_STORAGE_KEY);
    }
    return marker;
  } catch {
    return null;
  }
}

/** Clears the marker only if it is still the one for `sessionId`. */
export async function clearPendingLeave(sessionId: string): Promise<void> {
  try {
    const raw = await AsyncStorage.getItem(PENDING_LEAVE_STORAGE_KEY);
    const marker = parsePendingLeave(raw, Date.now());
    if (!raw || (marker && marker.sessionId !== sessionId)) return;
    await AsyncStorage.removeItem(PENDING_LEAVE_STORAGE_KEY);
  } catch {}
}

// ── Journey intent (PR #33, audit D14) ──────────────────────────────
// Meet/their-route mode + navigation state used to be screen-local
// useState only: process death silently dropped a mid-meet journey.
// The intent (never the route itself — that is always refetched
// fresh) persists alongside the session context and is restored
// only when the session id still matches.
export const JOURNEY_INTENT_STORAGE_KEY = '@parallel_drive_journey_intent_v1';

export async function saveJourneyIntent(intent: JourneyIntent): Promise<void> {
  try {
    await AsyncStorage.setItem(JOURNEY_INTENT_STORAGE_KEY, JSON.stringify(intent));
  } catch {
    // Best-effort: losing intent degrades to the overview, never a crash.
  }
}

export async function getJourneyIntent(
  sessionId: string | null | undefined
): Promise<JourneyIntent | null> {
  try {
    const raw = await AsyncStorage.getItem(JOURNEY_INTENT_STORAGE_KEY);
    return parseJourneyIntent(raw, sessionId);
  } catch {
    return null;
  }
}

export async function clearJourneyIntent(): Promise<void> {
  try {
    await AsyncStorage.removeItem(JOURNEY_INTENT_STORAGE_KEY);
  } catch {}
}
