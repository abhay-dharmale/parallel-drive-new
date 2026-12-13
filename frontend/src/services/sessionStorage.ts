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
 */
export async function clearActiveSession(): Promise<void> {
  try {
    await AsyncStorage.removeItem(ACTIVE_SESSION_STORAGE_KEY);
    await AsyncStorage.removeItem(JOURNEY_INTENT_STORAGE_KEY);
  } catch (err) {
    console.error('[sessionStorage] Failed to clear active session context:', err);
  }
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
