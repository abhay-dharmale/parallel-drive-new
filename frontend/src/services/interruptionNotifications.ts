/**
 * interruptionNotifications.ts — pure policy for drive interruption
 * notifications (background-hours amendment to PR #53; per-
 * participant group semantics, 5-device Phase 3C).
 *
 * The drive must tell the user what happened while the app was
 * minimised — a driver went quiet, own sync died, destination/route
 * changed, a driver joined/left, the drive ended, a vibe/message
 * landed, music stopped — without ever banner-ing over the
 * foreground app (in-app state and toasts already cover that) and
 * without spamming: every kind is deduped and cooled down PER
 * PARTICIPANT (one driver's vibe never silences another's), and the
 * "episode" kinds (member quiet, own sync lost) fire exactly once
 * per episode per member, with one recovery notice when the
 * episode ends. Two or more members quiet at once collapse into
 * ONE aggregated notice instead of a stack of alerts.
 *
 * Pure decisions, no platform imports: the platform service
 * (interruptionNotificationService.ts) only presents what this
 * module approves, and AppContext only feeds it observations.
 * Behaviourally unit-tested in tests/interruption_notifications.test.js
 * and tests/five_device_phase3_notifications.test.js.
 *
 * 2-driver compatibility: with no participant id / no group summary
 * the copy, identifiers and cooldown behaviour are exactly the
 * pre-group ones.
 */

export type InterruptionKind =
  | 'partner_quiet'
  | 'partner_recovered'
  | 'participant_joined'
  | 'participant_left'
  | 'sync_lost'
  | 'sync_recovered'
  | 'destination_changed'
  | 'route_changed'
  | 'partner_ended'
  | 'vibe_message'
  | 'music_stopped'
  | 'lease_expiring';

/** Member fix older than this = quiet. Matches PARTICIPANT_OFFLINE_MS
 *  (participants.ts): the puck already reads offline at 2min, so the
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
/** Background warning before the 6-hour lease limit: close enough
 *  to act on, early enough to find the phone and extend. */
export const LEASE_WARNING_LEAD_MS = 15 * 60_000;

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
 * Per-kind cooldown, applied per participant (see event()): the
 * same kind from the same driver cannot notify again inside this
 * window, however many distinct events arrive; a different driver
 * is never silenced by someone else's notice. Episode kinds use
 * their once-per-episode flag instead (cooldown 0 here).
 */
export const INTERRUPTION_COOLDOWN_MS: Record<InterruptionKind, number> = {
  partner_quiet: 0,
  partner_recovered: 0,
  participant_joined: 15_000,
  participant_left: 15_000,
  sync_lost: 0,
  sync_recovered: 0,
  destination_changed: 10_000,
  route_changed: 10_000,
  partner_ended: 0, // deduped by session key instead
  vibe_message: 15_000,
  music_stopped: 60_000,
  lease_expiring: 0, // deduped per end time instead
};

const ALERT_KINDS: ReadonlySet<InterruptionKind> = new Set([
  'partner_quiet',
  'sync_lost',
  'partner_ended',
  'music_stopped',
  'lease_expiring',
]);

/** Kinds whose notices are per-driver: identifier carries the actor
 *  id so two drivers' notices coexist in the shade instead of
 *  replacing each other. Session-level kinds (sync/music/ended)
 *  keep one identifier for the whole drive. */
const PER_PARTICIPANT_KINDS: ReadonlySet<InterruptionKind> = new Set([
  'partner_quiet',
  'partner_recovered',
  'participant_joined',
  'participant_left',
  'destination_changed',
  'route_changed',
  'vibe_message',
]);

/** Identifier of the aggregated "N drivers quiet" notice. */
export const QUIET_GROUP_IDENTIFIER = 'pd-interruption-partner_quiet-group';

export function interruptionIdentifier(
  kind: InterruptionKind,
  participantId?: string | null
): string {
  if (participantId && PER_PARTICIPANT_KINDS.has(kind)) {
    return `pd-interruption-${kind}-${participantId}`;
  }
  return `pd-interruption-${kind}`;
}

export interface InterruptionNotice {
  kind: InterruptionKind;
  title: string;
  body: string;
  channelId: InterruptionChannelId;
  /** Stable identifier: re-presenting replaces, never stacks.
   *  Per-participant kinds include the driver id. */
  identifier: string;
  /** Driver this notice is about, when it is about one driver. */
  participantId?: string;
  /** Shade identifiers this notice supersedes (recovery dismisses
   *  its quiet alert; the aggregate dismisses the individual
   *  quiet notices it collapses). Presentation dismisses these
   *  before presenting. */
  dismissIdentifiers?: string[];
}

/** Group summary, or a provider for it. Providers are resolved
 *  ONLY when a notice is actually constructed — callers on hot
 *  paths (every member fix, every sync observation) pass their
 *  summary function and pay nothing when no notice fires. */
export type GroupSummaryInput =
  | string
  | null
  | undefined
  | (() => string | null);

export interface InterruptionContentOptions {
  /** Driver the notice is about (attribution + identifier). */
  participantId?: string | null;
  /** One-line group summary ("4 drivers · nearest Ana 1.2 km ·
   *  2 live · 1 stale") appended to the body in group drives.
   *  Undefined in a 2-driver drive: copy stays the classic pair
   *  wording. */
  groupSummary?: GroupSummaryInput;
  /** Vibe audience: 'targeted' = sent to me only, 'everyone' =
   *  sent to the whole group. Undefined = classic pair copy. */
  audience?: 'targeted' | 'everyone';
  /** Names for the aggregated quiet notice (≥2). */
  quietNames?: string[];
  /** Names still quiet, named in a recovery/aggregate update. */
  stillQuietNames?: string[];
}

export interface InterruptionEventInput {
  kind: Exclude<
    InterruptionKind,
    'partner_quiet' | 'partner_recovered' | 'sync_lost' | 'sync_recovered'
  >;
  /** True while the app is not backgrounded: never notify. */
  foreground: boolean;
  nowMs: number;
  /** Acting driver's display name, when known. (Historically
   *  partnerName; in a group this is whoever actually did it.) */
  partnerName?: string | null;
  actorName?: string | null;
  /** Acting driver's id: per-participant identifier + cooldown. */
  actorId?: string | null;
  /** Short human detail (destination name, message text, song…). */
  detail?: string | null;
  /** Event identity for dedupe (eventId / sessionId / songId…). */
  dedupeKey?: string | null;
  groupSummary?: GroupSummaryInput;
  audience?: 'targeted' | 'everyone';
}

function clean(value: string | null | undefined, fallback: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  // Partner-supplied text lands in a system notification: cap it so a
  // crafted payload cannot flood the shade.
  return trimmed ? trimmed.slice(0, 120) : fallback;
}

/** "Ana", "Ana and Ben", "Ana, Ben and Cara" — names capped. */
function joinNames(names: string[]): string {
  const cleanNames = names.map((n) => clean(n, 'Driver'));
  if (cleanNames.length <= 1) return cleanNames[0] ?? 'Driver';
  return `${cleanNames.slice(0, -1).join(', ')} and ${
    cleanNames[cleanNames.length - 1]
  }`;
}

export function interruptionNoticeContent(
  kind: InterruptionKind,
  partnerName?: string | null,
  detail?: string | null,
  options: InterruptionContentOptions = {}
): InterruptionNotice {
  const partner = clean(partnerName, 'Your partner');
  const info = clean(detail, '');
  const summary = clean(
    typeof options.groupSummary === 'function'
      ? options.groupSummary()
      : options.groupSummary,
    ''
  );
  const quietNames = (options.quietNames ?? []).filter(Boolean);
  const stillQuiet = (options.stillQuietNames ?? []).filter(Boolean);
  let title: string;
  let body: string;
  switch (kind) {
    case 'partner_quiet':
      if (quietNames.length >= 2) {
        title = `${quietNames.length} drivers' locations paused`;
        body = `${joinNames(
          quietNames
        )} have not updated for over 2 minutes. Their last known positions are on the map.`;
      } else if (options.participantId) {
        title = `${partner}'s location paused`;
        body = `${partner}'s location has not updated for over 2 minutes. Their last known position is on the map.`;
      } else {
        title = 'Partner location paused';
        body = `${partner}'s location has not updated for over 2 minutes. Their last known position is on the map.`;
      }
      break;
    case 'partner_recovered':
      title = options.participantId
        ? `${partner}'s location is back`
        : 'Partner location is back';
      body = `${partner}'s location is updating again.`;
      if (stillQuiet.length > 0) {
        body += ` ${joinNames(stillQuiet)} ${
          stillQuiet.length === 1 ? 'is' : 'are'
        } still paused.`;
      }
      break;
    case 'participant_joined':
      title = 'Driver joined';
      body = `${partner} joined the drive.`;
      break;
    case 'participant_left':
      title = 'Driver left';
      body = summary
        ? `${partner} left the drive. Everyone else continues.`
        : `${partner} left the drive.`;
      break;
    case 'sync_lost':
      title = 'Drive connection lost';
      body =
        'Parallel Drive cannot reach the session right now. Location sharing will resume automatically when the connection returns.';
      break;
    case 'sync_recovered':
      title = 'Drive connection restored';
      body = summary
        ? 'You are back in sync with the drive.'
        : 'You are back in sync with your drive partner.';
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
      if (options.audience === 'everyone') {
        body = info
          ? `${partner} to everyone: ${info}`
          : `${partner} sent everyone a vibe.`;
      } else if (options.audience === 'targeted') {
        body = info || `${partner} sent you a vibe.`;
      } else {
        body = info || `${partner} sent you a vibe.`;
      }
      break;
    case 'music_stopped':
      title = 'Music stopped';
      body = info
        ? `Playback stopped: ${info}. Tap to open the drive.`
        : 'Music playback stopped. Tap to open the drive.';
      break;
    case 'lease_expiring':
      title = 'Drive ending soon';
      body = info
        ? `This drive ends at ${info}. Open Parallel Drive before then if you want to keep it going.`
        : 'This drive ends in about 15 minutes. Open Parallel Drive before then if you want to keep it going.';
      break;
  }
  if (summary) body = `${body} ${summary}.`;
  const isAggregate = kind === 'partner_quiet' && quietNames.length >= 2;
  return {
    kind,
    title,
    body,
    channelId: ALERT_KINDS.has(kind)
      ? INTERRUPTION_CHANNELS.alerts
      : INTERRUPTION_CHANNELS.updates,
    identifier: isAggregate
      ? QUIET_GROUP_IDENTIFIER
      : interruptionIdentifier(kind, options.participantId),
    ...(options.participantId && !isAggregate
      ? { participantId: options.participantId }
      : null),
  };
}

/** One other member's quiet-check observation. */
export interface MemberQuietObservation {
  userId: string;
  displayName?: string | null;
  /** Fix time of their newest fix; null/0 = none yet. */
  lastFixAtMs: number | null;
  /** False = known departed/disconnected: never reads as quiet. */
  connected?: boolean;
}

interface QuietEpisode {
  displayName: string;
  notified: boolean;
}

/**
 * Stateful policy for one drive. Create per session; reset() when
 * the session clears so episodes/cooldowns never leak across drives.
 */
export class InterruptionNotificationPolicy {
  private quietEpisodes = new Map<string, QuietEpisode>();
  private lastSyncSuccessAtMs: number | null = null;
  private syncUnhealthySinceMs: number | null = null;
  private syncLostNotified = false;
  private lastNotifiedAtMs = new Map<string, number>();
  private seenDedupeKeys = new Set<string>();
  private leaseWarnedEndsAtMs = new Set<number>();

  /** Hot-path peek: is there a notified quiet episode for this
   *  member? Lets fix handlers skip recovery work entirely on the
   *  overwhelmingly common no-episode fix. */
  hasQuietEpisode(userId: string): boolean {
    return this.quietEpisodes.get(userId)?.notified === true;
  }

  reset(): void {
    this.quietEpisodes.clear();
    this.lastSyncSuccessAtMs = null;
    this.syncUnhealthySinceMs = null;
    this.syncLostNotified = false;
    this.lastNotifiedAtMs.clear();
    this.seenDedupeKeys.clear();
    this.leaseWarnedEndsAtMs.clear();
  }

  /**
   * 15-minutes-before-the-lease-limit warning, background only.
   * Once per end time: extending moves the end, so the new end
   * earns its own warning; repeated checks inside the window
   * never re-fire. A foreground check (the extend prompt/modal
   * owns that surface) does not consume the warning — backgrounding
   * inside the window still alerts.
   */
  checkLeaseExpiring(input: {
    nowMs: number;
    foreground: boolean;
    endsAtMs: number | null;
    /** Clock label for the end, e.g. "21:40". */
    endsAtLabel?: string | null;
  }): InterruptionNotice | null {
    if (input.foreground || input.endsAtMs === null) return null;
    const remainingMs = input.endsAtMs - input.nowMs;
    if (remainingMs <= 0 || remainingMs > LEASE_WARNING_LEAD_MS) return null;
    if (this.leaseWarnedEndsAtMs.has(input.endsAtMs)) return null;
    this.leaseWarnedEndsAtMs.add(input.endsAtMs);
    return interruptionNoticeContent(
      'lease_expiring',
      null,
      input.endsAtLabel ?? null
    );
  }

  /**
   * Periodic / event-driven quiet check over the whole roster.
   * Fires once per quiet episode PER MEMBER, only while
   * backgrounded. A foreground check does NOT consume any
   * once-flag: the in-app stale UI covers the foreground, and
   * backgrounding later in the same episode still earns the alert.
   *
   * Aggregation: when ≥2 members are in a notified quiet episode
   * at once, the result is ONE aggregated notice (stable group
   * identifier, re-presented with the updated name list as members
   * join the episode) and it dismisses the individual notices it
   * collapses — the shade never stacks quiet alerts.
   */
  checkMembersQuiet(input: {
    nowMs: number;
    foreground: boolean;
    members: MemberQuietObservation[];
    groupSummary?: GroupSummaryInput;
    /** Internal: legacy single-member checks must not prune other
     *  members' episodes they simply did not observe. */
    pruneAbsent?: boolean;
  }): InterruptionNotice[] {
    const presentIds = new Set(input.members.map((m) => m.userId));
    // A member who left the roster ends their episode silently —
    // the participant_left notice is the record, not a quiet alert
    // for someone who is no longer in the drive.
    if (input.pruneAbsent !== false) {
      for (const userId of Array.from(this.quietEpisodes.keys())) {
        if (!presentIds.has(userId)) this.quietEpisodes.delete(userId);
      }
    }
    const quietNow: MemberQuietObservation[] = [];
    for (const member of input.members) {
      if (member.connected === false) continue;
      if (!member.lastFixAtMs || !(member.lastFixAtMs > 0)) continue;
      if (input.nowMs - member.lastFixAtMs < PARTNER_QUIET_MS) continue;
      quietNow.push(member);
    }
    const newlyQuiet = quietNow.filter(
      (m) => !this.quietEpisodes.get(m.userId)?.notified
    );
    if (newlyQuiet.length === 0 || input.foreground) return [];
    for (const member of newlyQuiet) {
      this.quietEpisodes.set(member.userId, {
        displayName: clean(member.displayName, 'Driver'),
        notified: true,
      });
    }
    // Everyone currently quiet whose episode has been notified —
    // including members alerted individually before a second
    // member went quiet (they collapse into the aggregate now).
    const notifiedQuiet = quietNow.filter(
      (m) => this.quietEpisodes.get(m.userId)?.notified
    );
    if (notifiedQuiet.length >= 2) {
      const notice = interruptionNoticeContent('partner_quiet', null, null, {
        quietNames: notifiedQuiet.map(
          (m) => this.quietEpisodes.get(m.userId)?.displayName ?? 'Driver'
        ),
        groupSummary: input.groupSummary,
      });
      notice.dismissIdentifiers = notifiedQuiet.map((m) =>
        interruptionIdentifier('partner_quiet', m.userId)
      );
      return [notice];
    }
    const member = notifiedQuiet[0];
    return [
      interruptionNoticeContent('partner_quiet', member.displayName, null, {
        participantId: member.userId,
        groupSummary: input.groupSummary,
      }),
    ];
  }

  /**
   * Legacy single-partner quiet check (2-driver callers / pre-
   * roster window). Same episode semantics, classic identifier
   * and copy.
   */
  checkPartnerQuiet(input: {
    nowMs: number;
    foreground: boolean;
    /** Fix time of the newest partner fix; null/0 = none yet. */
    lastPartnerFixAtMs: number | null;
    partnerConnected: boolean;
    partnerName?: string | null;
    partnerId?: string | null;
    groupSummary?: GroupSummaryInput;
  }): InterruptionNotice | null {
    const notices = this.checkMembersQuiet({
      nowMs: input.nowMs,
      foreground: input.foreground,
      members: [
        {
          userId: input.partnerId ?? '__legacy_partner__',
          displayName: input.partnerName,
          lastFixAtMs: input.lastPartnerFixAtMs,
          connected: input.partnerConnected,
        },
      ],
      groupSummary: input.groupSummary,
      pruneAbsent: false,
    });
    const notice = notices[0] ?? null;
    if (notice && !input.partnerId) {
      // Classic 2-driver surface: legacy identifier + title.
      return interruptionNoticeContent('partner_quiet', input.partnerName);
    }
    return notice;
  }

  /**
   * A fresh fix landed for one member. Recovery notice only if
   * their quiet alert actually went out and the user is still
   * backgrounded — foreground users see the puck go live, no
   * banner needed (the episode still clears).
   *
   * `stillQuiet` = other members the caller believes are still
   * quiet; only those with a notified episode count. If ≥2 remain,
   * the aggregate is re-presented with the updated list (naming
   * who recovered in the body) instead of a separate recovery
   * banner; if exactly 1 remains, the recovery notice names them
   * as still paused and dismisses the aggregate.
   */
  observeMemberFix(input: {
    userId: string;
    foreground: boolean;
    displayName?: string | null;
    stillQuiet?: { userId: string; displayName?: string | null }[];
    groupSummary?: GroupSummaryInput;
  }): InterruptionNotice[] {
    const episode = this.quietEpisodes.get(input.userId);
    if (!episode?.notified) return [];
    const notifiedCountBefore = Array.from(
      this.quietEpisodes.values()
    ).filter((e) => e.notified).length;
    this.quietEpisodes.delete(input.userId);
    if (input.foreground) return [];
    const remaining = (input.stillQuiet ?? []).filter(
      (m) =>
        m.userId !== input.userId &&
        this.quietEpisodes.get(m.userId)?.notified
    );
    const recoveredName = clean(input.displayName, episode.displayName);
    if (remaining.length >= 2) {
      const notice = interruptionNoticeContent('partner_quiet', null, null, {
        quietNames: remaining.map(
          (m) =>
            this.quietEpisodes.get(m.userId)?.displayName ??
            clean(m.displayName, 'Driver')
        ),
        groupSummary: input.groupSummary,
      });
      notice.body = `${recoveredName}'s location is back. ${notice.body}`;
      notice.dismissIdentifiers = [
        interruptionIdentifier('partner_quiet', input.userId),
        ...remaining.map((m) =>
          interruptionIdentifier('partner_quiet', m.userId)
        ),
      ];
      return [notice];
    }
    const notice = interruptionNoticeContent(
      'partner_recovered',
      recoveredName,
      null,
      {
        participantId:
          input.userId === '__legacy_partner__' ? null : input.userId,
        groupSummary: input.groupSummary,
        stillQuietNames: remaining.map(
          (m) =>
            this.quietEpisodes.get(m.userId)?.displayName ??
            clean(m.displayName, 'Driver')
        ),
      }
    );
    notice.dismissIdentifiers = [
      interruptionIdentifier(
        'partner_quiet',
        input.userId === '__legacy_partner__' ? null : input.userId
      ),
      ...(notifiedCountBefore >= 2 ? [QUIET_GROUP_IDENTIFIER] : []),
    ];
    return [notice];
  }

  /** Legacy single-partner recovery (see checkPartnerQuiet). */
  observePartnerFix(input: {
    foreground: boolean;
    partnerName?: string | null;
    partnerId?: string | null;
    groupSummary?: GroupSummaryInput;
  }): InterruptionNotice | null {
    const notices = this.observeMemberFix({
      userId: input.partnerId ?? '__legacy_partner__',
      foreground: input.foreground,
      displayName: input.partnerName,
      groupSummary: input.groupSummary,
    });
    return notices[0] ?? null;
  }

  /**
   * Own-sync health observation. `healthy` = realtime subscribed
   * AND heartbeat succeeding (member-fix age is deliberately NOT
   * part of this — that is partner_quiet's signal, and conflating
   * them double-alerts one root cause). Lost fires once when the last successful sync is
   * >SYNC_LOST_MS old and unhealth has been observed for
   * SYNC_LOST_CONFIRM_MS, while backgrounded;
   * recovery fires once when health returns after a sent alert.
   * Session-level: one episode for the whole drive, however many
   * members it has.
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
    groupSummary?: GroupSummaryInput;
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
      const notice = interruptionNoticeContent('sync_recovered', null, null, {
        groupSummary: input.groupSummary,
      });
      notice.dismissIdentifiers = [
        interruptionIdentifier('sync_lost'),
      ];
      return notice;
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
    return interruptionNoticeContent('sync_lost', null, null, {
      groupSummary: input.groupSummary,
    });
  }

  /**
   * One-shot event kinds (joined/left/destination/route/end/vibe/
   * music). Foreground events never notify and never consume
   * dedupe or cooldown — in-app toasts own the foreground.
   * Cooldown and identifier are per acting participant for
   * per-participant kinds; session-level kinds (partner_ended,
   * music_stopped) share one cooldown/identifier per drive.
   */
  event(input: InterruptionEventInput): InterruptionNotice | null {
    if (input.foreground) return null;
    const dedupeKey = input.dedupeKey
      ? `${input.kind}:${input.dedupeKey}`
      : null;
    if (dedupeKey && this.seenDedupeKeys.has(dedupeKey)) return null;
    const cooldownKey = PER_PARTICIPANT_KINDS.has(input.kind)
      ? `${input.kind}:${input.actorId ?? ''}`
      : input.kind;
    const cooldown = INTERRUPTION_COOLDOWN_MS[input.kind];
    const last = this.lastNotifiedAtMs.get(cooldownKey);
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
    this.lastNotifiedAtMs.set(cooldownKey, input.nowMs);
    // A departed member's quiet episode ends with them: the left
    // notice supersedes any quiet alert still in the shade.
    const notice = interruptionNoticeContent(
      input.kind,
      input.actorName ?? input.partnerName,
      input.detail,
      {
        participantId: input.actorId,
        groupSummary: input.groupSummary,
        audience: input.audience,
      }
    );
    if (input.kind === 'participant_left' && input.actorId) {
      const episode = this.quietEpisodes.get(input.actorId);
      const notifiedCountBefore = Array.from(
        this.quietEpisodes.values()
      ).filter((e) => e.notified).length;
      this.quietEpisodes.delete(input.actorId);
      if (episode?.notified) {
        notice.dismissIdentifiers = [
          interruptionIdentifier('partner_quiet', input.actorId),
          ...(notifiedCountBefore >= 2 ? [QUIET_GROUP_IDENTIFIER] : []),
        ];
      }
    }
    return notice;
  }
}
