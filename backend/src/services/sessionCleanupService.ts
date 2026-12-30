import supabase from './supabaseClient';









let cleanupTimer: NodeJS.Timeout | null = null;

export async function runSessionCleanup(): Promise<{
  waitingExpired: number;
  activeExpired: number;
  locationsDeleted: number;
}> {
  try {
    // Attempt stored procedure first
    const { data, error } = await supabase.rpc('cleanup_expired_sessions');
    if (!error && data) {
      return {
        waitingExpired: data.waiting_expired ?? 0,
        activeExpired: data.lease_expired ?? 0,
        locationsDeleted: data.locations_deleted ?? data.locations_cleaned ?? 0,
      };
    }
  } catch {
    // Fall back to direct SQL queries below
  }

  const nowIso = new Date().toISOString();
  const waitingCutoff = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  let waitingExpired = 0;
  let activeExpired = 0;
  let locationsDeleted = 0;

  try {
    // 1. Expire waiting sessions older than 2 hours (matches join/GET checks)
    const { data: waiting, error: waitErr } = await supabase
      .from('sessions')
      .update({ status: 'ended', ended_at: nowIso, termination_reason: 'waiting_timeout' })
      .eq('status', 'waiting')
      .lt('created_at', waitingCutoff)
      .select('id');

    if (!waitErr && waiting) {
      waitingExpired = waiting.length;
    }

    // 2. Expire active sessions whose lease_expires_at, max_expires_at, or scheduled_end_at has passed,
    // or fallback if lifecycle timestamps are NULL (6h lease / 24h
    // ceiling count from ACTIVATION, created_at only when the row
    // was never stamped activated — same rule as lib/sessionExpiry
    // and the cleanup_expired_sessions cron function).
    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const sixHoursAgo = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString();

    const { data: active, error: actErr } = await supabase
      .from('sessions')
      .update({ status: 'ended', ended_at: nowIso, termination_reason: 'lease_expired' })
      .eq('status', 'active')
      .or(
        `lease_expires_at.lte.${nowIso},max_expires_at.lte.${nowIso},scheduled_end_at.lte.${nowIso},activated_at.lte.${twentyFourHoursAgo},and(activated_at.is.null,created_at.lte.${twentyFourHoursAgo}),and(lease_expires_at.is.null,activated_at.lte.${sixHoursAgo}),and(lease_expires_at.is.null,activated_at.is.null,created_at.lte.${sixHoursAgo})`
      )
      .select('id');

    if (!actErr && active) {
      activeExpired = active.length;
    }

    // 3. Delete session_locations for ended sessions
    const { data: endedSessions } = await supabase
      .from('sessions')
      .select('id')
      .eq('status', 'ended');

    if (endedSessions && endedSessions.length > 0) {
      const endedIds = endedSessions.map((s) => s.id);
      const { data: delLocs } = await supabase
        .from('session_locations')
        .delete()
        .in('session_id', endedIds)
        .select('id');

      if (delLocs) {
        locationsDeleted = delLocs.length;
      }
    }

    // 4. Delete stale locations older than 10 mins
    const tenMinsAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await supabase
      .from('session_locations')
      .delete()
      .lt('updated_at', tenMinsAgo);

    // 5. Purge ended session tombstones older than 2 hours
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    await supabase
      .from('sessions')
      .delete()
      .eq('status', 'ended')
      .or(`ended_at.lte.${twoHoursAgo},and(ended_at.is.null,created_at.lte.${twoHoursAgo})`);

  } catch (err) {
    console.warn('[session-cleanup] fallback cleanup warning:', (err as Error).message);
  }

  return { waitingExpired, activeExpired, locationsDeleted };
}

export function startScheduledCleanup(intervalMs: number = 60000): void {
  if (cleanupTimer) return;
  // Run once on startup
  runSessionCleanup().catch(() => {});
  cleanupTimer = setInterval(() => {
    runSessionCleanup().catch((err) => {
      console.warn('[session-cleanup] interval error:', err);
    });
  }, intervalMs);
}

export function stopScheduledCleanup(): void {
  if (cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
  }
}
