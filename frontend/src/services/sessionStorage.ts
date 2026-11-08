import AsyncStorage from '@react-native-async-storage/async-storage';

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
  } catch (err) {
    console.error('[sessionStorage] Failed to clear active session context:', err);
  }
}

