/**
 * sessionExpiry.ts — ends a session whose time is up, exactly once.
 *
 * The write only applies to the row that was judged expired: a
 * "Keep 6h", a join or an explicit end that lands in between wins,
 * and is re-read instead of overwritten. Positions are deleted only
 * by the request that actually ended the drive.
 */
import supabase from './supabaseClient';
import { dueExpiryReason, type ExpirableSession } from '../lib/sessionExpiry';
import { UpstreamUnavailableError } from '../lib/upstreamError';

const LIFECYCLE =
  'id, status, created_at, activated_at, lease_expires_at, max_expires_at, scheduled_end_at, termination_reason';
const GUARDED = ['activated_at', 'lease_expires_at', 'max_expires_at', 'scheduled_end_at'] as const;

/**
 * Expire `session` if due. Its lifecycle fields are refreshed in
 * place when a concurrent write won, so callers answer with the
 * current truth. Returns true when the session is over.
 */
export async function expireSessionIfDue(
  session: ExpirableSession,
  nowMs: number
): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const reason = dueExpiryReason(session, nowMs);
    if (!reason) return session.status === 'ended';

    let write = supabase
      .from('sessions')
      .update({
        status: 'ended',
        ended_at: new Date(nowMs).toISOString(),
        termination_reason: reason,
      })
      .eq('id', session.id)
      .eq('status', session.status);
    for (const column of GUARDED) {
      const seen = session[column];
      if (seen === undefined) continue;
      write = seen === null ? write.is(column, null) : write.eq(column, seen);
    }
    const { data: won, error } = await write.select('id');
    if (error) throw new UpstreamUnavailableError('session expiry', error);
    if (won && won.length > 0) {
      await supabase.from('session_locations').delete().eq('session_id', session.id);
      session.status = 'ended';
      session.termination_reason = reason;
      return true;
    }

    const { data: fresh, error: readError } = await supabase
      .from('sessions')
      .select(LIFECYCLE)
      .eq('id', session.id)
      .maybeSingle();
    if (readError) throw new UpstreamUnavailableError('session', readError);
    if (!fresh) {
      session.status = 'ended';
      return true;
    }
    Object.assign(session, fresh);
  }
  throw new UpstreamUnavailableError('session expiry');
}
