/**
 * syncRecovery.ts — foreground resync policy (PR-2, 2026-12-25 device report).
 *
 * Minimising the app killed partner + all sync and never recovered:
 * a half-open ("zombie") realtime socket still reports state 'joined',
 * so foreground recovery declared it healthy and did nothing — no
 * probe, no reconcile, heartbeat possibly dead with its channel.
 *
 * Pure decisions, behaviourally testable:
 * - Every foreground return with a live session resyncs (reconcile +
 *   immediate heartbeat + queue flush), deduped against rapid
 *   active/inactive flaps (notification shade, permission dialogs).
 * - A channel in a terminal state rebuilds immediately; a 'joined'
 *   channel must pass a timed broadcast probe or it rebuilds too.
 * - Heartbeat watchdog: no tick for >45s while foregrounded = kick.
 */

export const RESYNC_DEDUPE_MS = 5_000;
export const CHANNEL_PROBE_TIMEOUT_MS = 2_500;
export const HEARTBEAT_WATCHDOG_MS = 45_000;
/** Critical broadcasts (destination/route/nav/end) queue far longer
 *  than vibes (60s): a destination change made in a tunnel must land
 *  when the link returns, bounded so stale intent cannot resurrect. */
export const CRITICAL_QUEUE_TTL_MS = 10 * 60_000;
export const CRITICAL_QUEUE_MAX = 16;
/** A critical send that has not resolved in this window is treated
 *  as lost into a zombie socket and queued for flush instead. */
export const CRITICAL_SEND_TIMEOUT_MS = 3_000;

export type ForegroundResyncAction = 'skip' | 'resync' | 'rebuild';

export function foregroundResyncDecision(input: {
  nowMs: number;
  lastResyncAtMs: number;
  hasSession: boolean;
  channelState: string | null | undefined;
  hasChannel: boolean;
}): ForegroundResyncAction {
  if (!input.hasSession) return 'skip';
  if (input.nowMs - input.lastResyncAtMs < RESYNC_DEDUPE_MS) return 'skip';
  if (
    !input.hasChannel ||
    input.channelState === 'closed' ||
    input.channelState === 'errored' ||
    input.channelState === 'leaving'
  ) {
    return 'rebuild';
  }
  // 'joined'/'joining'/unknown: never trust it after backgrounding —
  // resync and probe; probe failure escalates to rebuild.
  return 'resync';
}

export function heartbeatWatchdogDue(nowMs: number, lastTickAtMs: number): boolean {
  if (!(lastTickAtMs > 0)) return true;
  return nowMs - lastTickAtMs > HEARTBEAT_WATCHDOG_MS;
}

/** Queue keys: latest intent wins per surface, so a queued stale
 *  destination can never overwrite a newer one on flush. */
export const criticalQueueKey = {
  destination: 'critical:destination',
  navigation: 'critical:navigation',
  routeProposal: (proposalId: string) => `critical:route-proposal:${proposalId}`,
  routeDecision: (proposalId: string) => `critical:route-decision:${proposalId}`,
  sessionDecision: 'critical:session-decision',
};
