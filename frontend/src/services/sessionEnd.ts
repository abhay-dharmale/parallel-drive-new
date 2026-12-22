/**
 * sessionEnd.ts — durable "end this drive on the server" (post-PR #45).
 *
 * End Drive navigates Home on the tap frame; the PATCH /end goes out
 * in the background. A pending-end marker (sessionStorage.ts) is
 * written on the tap and cleared here only on a terminal response, so
 * an app kill in that window is retried on next launch instead of
 * leaving the drive live on the server until expiry.
 */
import { authFetch } from './supabaseClient';
import { clearPendingEnd, getPendingEnd, isTerminalEndStatus } from './sessionStorage';

// One request per session at a time: the end chain and a launch flush
// must not double-send.
const inFlight = new Map<string, Promise<boolean>>();

/** Resolves true once the server has settled the end (marker cleared). */
export function sendSessionEnd(sessionId: string): Promise<boolean> {
  const existing = inFlight.get(sessionId);
  if (existing) return existing;
  const run = (async () => {
    try {
      const res = await authFetch(`/api/sessions/${encodeURIComponent(sessionId)}/end`, {
        method: 'PATCH',
      });
      if (!isTerminalEndStatus(res.status)) return false;
      await clearPendingEnd(sessionId);
      return true;
    } catch {
      return false; // network: marker stays, next launch retries
    } finally {
      inFlight.delete(sessionId);
    }
  })();
  inFlight.set(sessionId, run);
  return run;
}

/** Re-send a pending end left by a killed app. Never throws. */
export async function flushPendingEnd(): Promise<string | null> {
  const marker = await getPendingEnd();
  if (!marker) return null;
  void sendSessionEnd(marker.sessionId);
  return marker.sessionId;
}
