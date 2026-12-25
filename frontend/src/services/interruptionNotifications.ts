/**
 * interruptionNotifications.ts — pure policy for drive interruption
 * notifications (background-hours amendment to PR #53).
 *
 * The drive must tell the user what happened while the app was
 * minimised — partner went quiet, own sync died, destination/route
 * changed, partner ended, a vibe/message landed, music stopped —
 * without ever banner-ing over the foreground app (in-app state and
 * toasts already cover that) and without spamming: every kind is
 * deduped and cooled down, and the two "episode" kinds (partner
 * quiet, own sync lost) fire exactly once per episode, with one
 * recovery notice when the episode ends.
 *
 * Pure decisions, no platform imports: the platform service
 * (interruptionNotificationService.ts) only presents what this
 * module approves, and AppContext only feeds it observations.
 * Behaviourally unit-tested in tests/interruption_notifications.test.js.
 */

export type InterruptionKind =
  | 'partner_quiet'
  | 'partner_recovered'
  | 'sync_lost'
  | 'sync_recovered'
  | 'destination_changed'
  | 'route_changed'
  | 'partner_ended'
  | 'vibe_message'
  | 'music_stopped';

/** Partner fix older than this = quiet. Matches PARTNER_OFFLINE_MS
 *  (partnerRoute.ts): the puck already reads offline at 2min, so the
 *  notification and the in-app truth trip together. */
export const PARTNER_QUIET_MS = 120_000;
/** Own sync unhealthy for longer than this = lost. Long enough to
 *  ride out a tunnel / cell handover blip, short enough to matter. */
export const SYNC_LOST_MS = 30_000;
/** Confirm window: unhealth must also be observed continuously for
 *  this long before alerting. The 30s clock anchors at the last
 *  SUCCESSFUL sync (heartbeat/socket), so a failure first noticed
 *  late (heartbeat timeout) can cross 30s on its first observation;
 *  requiring 5s of observed unhealth keeps a brief blip that heals
 *  inside that window from alerting, while still firing ~35s after
 *  the last success instead of 70-85s (emulator, 2026-12-25). */
export const SYNC_LOST_CONFIRM_MS = 5_000;

/** Android channel per kind: alerts interrupt, updates inform. */
export const INTERRUPTION_CHANNELS = {
  alerts: 'drive-alerts',
  updates: 'drive-updates',
} as const;

export type InterruptionChannelId =
  (typeof INTERRUPTION_CHANNELS)[keyof typeof INTERRUPTION_CHANNELS];

/** Category whose default action opens the drive (tap-to-drive). */
export const INTERRUPTION_CATEGORY_ID = 'drive-open';
export const INTERRUPTION_OPEN_ACTION_ID = 'pd-open-drive';

/**
 * Per-kind cooldown: the same kind cannot notify again inside this
 * window, however many distinct events arrive. Episode kinds use
 * their once-per-episode flag instead (cooldown 0 here).
 */
export const INTERRUPTION_COOLDOWN_MS: Record<InterruptionKind, number> = {
  partner_quiet: 0,
  partner_recovered: 0,
  sync_lost: 0,
  sync_recovered: 0,
  destination_changed: 10_000,
  route_changed: 10_000,
  partner_ended: 0, // deduped by session key instead
  vibe_message: 15_000,
  music_stopped: 60_000,
};

const ALERT_KINDS: ReadonlySet<InterruptionKind> = new Set([
  'partner_quiet',
  'sync_lost',
  'partner_ended',
  'music_stopped',
]);

export interface InterruptionNotice {
  kind: InterruptionKind;
  title: string;
  body: string;
  channelId: InterruptionChannelId;
  /** Stable per-kind identifier: re-presenting replaces, never stacks. */
  identifier: string;
}

export interface InterruptionEventInput {
  kind: Exclude<
    InterruptionKind,
    'partner_quiet' | 'partner_recovered' | 'sync_lost' | 'sync_recovered'
  >;
  /** True while the app is not backgrounded: never notify. */
  foreground: boolean;
  nowMs: number;
  /** Partner display name, when known. */
  partnerName?: string | null;
  /** Short human detail (destination name, message text, song…). */
  detail?: string | null;
  /** Event identity for dedupe (eventId / sessionId / songId…). */
  dedupeKey?: string | null;
}

function clean(value: string | null | undefined, fallback: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  // Partner-supplied text lands in a system notification: cap it so a
  // crafted payload cannot flood the shade.
  return trimmed ? trimmed.slice(0, 120) : fallback;
}

export function interruptionNoticeContent(
  kind: InterruptionKind,
  partnerName?: string | null,
  detail?: string | null
): InterruptionNotice {
  const partner = clean(partnerName, 'Your partner');
  const info = clean(detail, '');
  let title: string;
  let body: string;
  switch (kind) {
    case 'partner_quiet':
      title = 'Partner location paused';
      body = `${partner}'s location has not updated for over 2 minutes. Their last known position is on the map.`;
      break;
    case 'partner_recovered':
      title = 'Partner location is back';
      body = `${partner}'s location is updating again.`;
      break;
    case 'sync_lost':
      title = 'Drive connection lost';
      body =
        'Parallel Drive cannot reach the session right now. Location sharing will resume automatically when the connection returns.';
      break;
    case 'sync_recovered':
      title = 'Drive connection restored';
      body = 'You are back in sync with your drive partner.';
      break;
    case 'destination_changed':
      title = 'Destination changed';
      body =
        info === 'destination cleared'
          ? `${partner} cleared the destination.`
          : info
            ? `${partner} changed the destination to ${info}.`
            : `${partner} changed the destination.`;
      break;
    case 'route_changed':
      title = 'Route changed';
      body = info
        ? `${partner} changed the route: ${info}`
        : `${partner} changed the route.`;
      break;
    case 'partner_ended':
      title = 'Drive ended';
      body = info || `${partner} ended the driving session.`;
      break;
    case 'vibe_message':
      title = `Message from ${partner}`;
      body = info || `${partner} sent you a vibe.`;
      break;
    case 'music_stopped':
      title = 'Music stopped';
      body = info
        ? `Playback stopped: ${info}. Tap to open the drive.`
        : 'Music playback stopped. Tap to open the drive.';
      break;
  }
  return {
    kind,
    title,
    body,
    channelId: ALERT_KINDS.has(kind)
      ? INTERRUPTION_CHANNELS.alerts
      : INTERRUPTION_CHANNELS.updates,
    identifier: `pd-interruption-${kind}`,
  };
}

/**
 * Stateful policy for one drive. Create per session; reset() when
 * the session clears so episodes/cooldowns never leak across drives.
 */
export class InterruptionNotificationPolicy {
  private partnerQuietNotified = false;
  private lastSyncSuccessAtMs: number | null = null;
  private syncUnhealthySinceMs: number | null = null;
  private syncLostNotified = false;
  private lastNotifiedAtMs = new Map<InterruptionKind, number>();
  private seenDedupeKeys = new Set<string>();

  reset(): void {
    this.partnerQuietNotified = false;
    this.lastSyncSuccessAtMs = null;
    this.syncUnhealthySinceMs = null;
    this.syncLostNotified = false;
    this.lastNotifiedAtMs.clear();
    this.seenDedupeKeys.clear();
  }

  /**
   * Periodic / event-driven partner-quiet check. Fires once per
   * quiet episode, only while backgrounded. A foreground check does
   * NOT consume the once-flag: the in-app stale UI covers the
   * foreground, and backgrounding later in the same episode still
   * earns the alert.
   */
  checkPartnerQuiet(input: {
    nowMs: number;
    foreground: boolean;
    /** Fix time of the newest partner fix; null/0 = none yet. */
    lastPartnerFixAtMs: number | null;
    partnerConnected: boolean;
    partnerName?: string | null;
  }): InterruptionNotice | null {
    if (!input.partnerConnected) return null;
    if (!input.lastPartnerFixAtMs || !(input.lastPartnerFixAtMs > 0)) return null;
    if (input.nowMs - input.lastPartnerFixAtMs < PARTNER_QUIET_MS) return null;
    if (this.partnerQuietNotified || input.foreground) return null;
    this.partnerQuietNotified = true;
    return interruptionNoticeContent('partner_quiet', input.partnerName);
  }

  /**
   * A fresh partner fix landed. Recovery notice only if the quiet
   * alert actually went out and the user is still backgrounded —
   * foreground users see the puck go live, no banner needed.
   */
  observePartnerFix(input: {
    foreground: boolean;
    partnerName?: string | null;
  }): InterruptionNotice | null {
    if (!this.partnerQuietNotified) return null;
    this.partnerQuietNotified = false;
    if (input.foreground) return null;
    return interruptionNoticeContent('partner_recovered', input.partnerName);
  }

  /**
   * Own-sync health observation. `healthy` = realtime subscribed
   * AND heartbeat succeeding (partner-fix age is deliberately NOT
   * part of this — that is partner_quiet's signal, and conflating
   * them double-alerts one root cause). Lost fires once when the last successful sync is
   * >SYNC_LOST_MS old and unhealth has been observed for
   * SYNC_LOST_CONFIRM_MS, while backgrounded;
   * recovery fires once when health returns after a sent alert.
   */
  observeSync(input: {
    nowMs: number;
    foreground: boolean;
    healthy: boolean;
    /** Time of the last proven sync success (heartbeat OK / socket
     *  SUBSCRIBED / probe OK). The 30s clock anchors here, NOT at
     *  the first failed observation — failure detection itself can
     *  lag 20-35s (heartbeat cadence + timeout), which used to push
     *  the alert to 70-85s after going offline. */
    lastSuccessAtMs?: number | null;
  }): InterruptionNotice | null {
    if (
      typeof input.lastSuccessAtMs === 'number' &&
      input.lastSuccessAtMs >= 0 &&
      (this.lastSyncSuccessAtMs === null ||
        input.lastSuccessAtMs > this.lastSyncSuccessAtMs)
    ) {
      this.lastSyncSuccessAtMs = input.lastSuccessAtMs;
    }
    if (input.healthy) {
      const wasNotified = this.syncLostNotified;
      // A healthy observation with no explicit success stamp is
      // itself the success evidence (unit tests / simple callers).
      if (input.lastSuccessAtMs === undefined) {
        this.lastSyncSuccessAtMs = input.nowMs;
      }
      this.syncUnhealthySinceMs = null;
      this.syncLostNotified = false;
      if (!wasNotified || input.foreground) return null;
      return interruptionNoticeContent('sync_recovered');
    }
    if (this.syncUnhealthySinceMs === null) {
      this.syncUnhealthySinceMs = input.nowMs;
    }
    // Anchor at last success; before any success this drive, the
    // first unhealthy observation is the only clock available.
    const anchorMs = this.lastSyncSuccessAtMs ?? this.syncUnhealthySinceMs;
    if (input.nowMs - anchorMs <= SYNC_LOST_MS) return null;
    // Brief-blip guard: a failure first noticed after the 30s mark
    // must still be unhealthy SYNC_LOST_CONFIRM_MS later.
    if (input.nowMs - this.syncUnhealthySinceMs < SYNC_LOST_CONFIRM_MS) {
      return null;
    }
    if (this.syncLostNotified || input.foreground) return null;
    this.syncLostNotified = true;
    return interruptionNoticeContent('sync_lost');
  }

  /**
   * One-shot event kinds (destination/route/end/vibe/music).
   * Foreground events never notify and never consume dedupe or
   * cooldown — in-app toasts own the foreground.
   */
  event(input: InterruptionEventInput): InterruptionNotice | null {
    if (input.foreground) return null;
    const dedupeKey = input.dedupeKey
      ? `${input.kind}:${input.dedupeKey}`
      : null;
    if (dedupeKey && this.seenDedupeKeys.has(dedupeKey)) return null;
    const cooldown = INTERRUPTION_COOLDOWN_MS[input.kind];
    const last = this.lastNotifiedAtMs.get(input.kind);
    if (cooldown > 0 && last !== undefined && input.nowMs - last < cooldown) {
      return null;
    }
    if (dedupeKey) {
      this.seenDedupeKeys.add(dedupeKey);
      // Bound memory on a long drive: dedupe only needs recency.
      if (this.seenDedupeKeys.size > 200) {
        const oldest = this.seenDedupeKeys.values().next().value;
        if (oldest !== undefined) this.seenDedupeKeys.delete(oldest);
      }
    }
    this.lastNotifiedAtMs.set(input.kind, input.nowMs);
    return interruptionNoticeContent(input.kind, input.partnerName, input.detail);
  }
}
