/**
 * sessionExpiry.ts — when is a session over by the clock (pure).
 * One definition for GET, heartbeat and decision.
 */
const HOUR_MS = 60 * 60 * 1000;
export const WAITING_TTL_MS = 2 * HOUR_MS;
const LEASE_FALLBACK_MS = 6 * HOUR_MS;
export const MAX_DRIVE_MS = 24 * HOUR_MS;

export interface ExpirableSession {
  id: string;
  status: string;
  created_at?: string | null;
  activated_at?: string | null;
  lease_expires_at?: string | null;
  max_expires_at?: string | null;
  scheduled_end_at?: string | null;
  termination_reason?: string | null;
}

const ms = (value: string | null | undefined): number | null =>
  value ? new Date(value).getTime() : null;

export function expiryAnchorMs(session: ExpirableSession, nowMs: number): number {
  return ms(session.activated_at) ?? ms(session.created_at) ?? nowMs;
}

export function maxExpiryMs(session: ExpirableSession, nowMs: number): number {
  return ms(session.max_expires_at) ?? expiryAnchorMs(session, nowMs) + MAX_DRIVE_MS;
}

export function dueExpiryReason(session: ExpirableSession, nowMs: number): string | null {
  if (session.status === 'waiting') {
    return nowMs - (ms(session.created_at) ?? nowMs) > WAITING_TTL_MS ? 'waiting_timeout' : null;
  }
  if (session.status !== 'active') return null;
  const age = nowMs - expiryAnchorMs(session, nowMs);
  if (nowMs >= maxExpiryMs(session, nowMs) || age >= MAX_DRIVE_MS) return 'max_duration_reached';
  const scheduled = ms(session.scheduled_end_at);
  if (scheduled !== null && scheduled <= nowMs) return 'scheduled_end';
  const lease = ms(session.lease_expires_at);
  return (lease !== null ? lease <= nowMs : age >= LEASE_FALLBACK_MS) ? 'lease_expired' : null;
}
