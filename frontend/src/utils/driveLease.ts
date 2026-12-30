/**
 * driveLease.ts — when does this drive end, and when do we ask?
 * (pure). A drive runs on a 6-hour lease the host can extend, up to
 * 24 hours; the server enforces it (backend lib/sessionExpiry.ts).
 */
const MINUTE_MS = 60_000;
const PROMPT_LEAD_MS = 30 * MINUTE_MS;
/** The host picked this end on purpose: a short reminder is enough. */
const SCHEDULED_LEAD_MS = 10 * MINUTE_MS;

export interface DriveEndInfo {
  endsAtMs: number;
  remainingMs: number;
  scheduled: boolean;
  /** False at the 24-hour limit: "keep driving" could add nothing. */
  canExtend: boolean;
}

const parse = (value: string | null | undefined): number | null => {
  const ms = value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
};

export function driveEndInfo(
  session: {
    leaseExpiresAt?: string | null;
    maxExpiresAt?: string | null;
    scheduledEndAt?: string | null;
  },
  nowMs: number
): DriveEndInfo | null {
  const lease = parse(session.leaseExpiresAt);
  if (lease === null) return null;
  const max = parse(session.maxExpiresAt);
  const scheduled = parse(session.scheduledEndAt);
  const endsAtMs = Math.min(lease, max ?? Infinity, scheduled ?? Infinity);
  return {
    endsAtMs,
    remainingMs: endsAtMs - nowMs,
    scheduled: scheduled !== null,
    canExtend: max === null || max - endsAtMs > MINUTE_MS,
  };
}

/** Ask once per end time; an extended drive asks again near its new end. */
export function shouldPromptExtend(
  info: DriveEndInfo | null,
  answeredEndsAtMs: number | null
): boolean {
  if (!info || info.remainingMs <= 0) return false;
  if (info.endsAtMs === answeredEndsAtMs) return false;
  return info.remainingMs <= (info.scheduled ? SCHEDULED_LEAD_MS : PROMPT_LEAD_MS);
}

export function timeLeftLabel(remainingMs: number): string {
  const total = Math.max(1, Math.round(remainingMs / MINUTE_MS));
  const hours = Math.floor(total / 60);
  const minutes = total % 60;
  if (hours === 0) return `${minutes} min`;
  return minutes === 0 ? `${hours} h` : `${hours} h ${minutes} min`;
}

/** Local wall-clock time, e.g. "21:40". */
export function clockLabel(ms: number): string {
  const d = new Date(ms);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** Text for a drive that ended by the clock; null = a person ended it. */
export function driveEndedByClockText(
  reason: string | null | undefined
): string | null {
  switch (reason) {
    case 'max_duration_reached':
      return 'Maximum 24-hour drive limit reached.';
    case 'waiting_timeout':
      return 'Session expired — 2 hour waiting limit.';
    case 'lease_expired':
      return 'The drive reached its time limit and was not extended.';
    case 'scheduled_end':
      return 'The drive ended at the time the host set.';
    default:
      return null;
  }
}

/** Presence windows mirroring backend lib/participants.ts. */
export const MEMBER_ONLINE_MS = 2 * MINUTE_MS;
export const HOST_SILENT_MS = 10 * MINUTE_MS;

export interface PresenceEntry {
  userId: string;
  role: 'host' | 'member';
  lastSeenAt: string | null;
}

const seenMs = (entry: PresenceEntry | undefined): number | null => {
  const ms = entry?.lastSeenAt ? Date.parse(entry.lastSeenAt) : NaN;
  return Number.isFinite(ms) ? ms : null;
};

/**
 * Stand-in extend (client mirror of the backend rule): the host
 * has been silent for over 10 minutes and this driver is an
 * online member, inside the last-30-minutes prompt window. For
 * "me", being on this screen is the online proof — my own roster
 * lastSeen can lag a heartbeat behind a foreground return, and
 * the server re-checks presence before it moves the lease. For
 * another driver (broadcast guard) their roster lastSeen must be
 * fresh. Unknown host presence fails closed.
 */
export function canStandInExtend(input: {
  roster: PresenceEntry[];
  userId: string | null | undefined;
  nowMs: number;
  endsAtMs?: number | null;
  /** True when userId is this device's driver. */
  isSelf?: boolean;
  /** This device cannot reach the server, so its roster is old:
   *  a quiet host may simply be this phone's own lost signal. */
  selfOffline?: boolean;
}): boolean {
  if (!input.userId || input.selfOffline) return false;
  if (
    input.endsAtMs !== undefined &&
    (input.endsAtMs === null ||
      input.endsAtMs - input.nowMs > PROMPT_LEAD_MS ||
      input.endsAtMs <= input.nowMs)
  ) {
    return false;
  }
  const host = input.roster.find((r) => r.role === 'host');
  const caller = input.roster.find((r) => r.userId === input.userId);
  if (!host || !caller || host.userId === input.userId) return false;
  const hostSeen = seenMs(host);
  if (hostSeen === null || input.nowMs - hostSeen <= HOST_SILENT_MS) return false;
  if (input.isSelf) return true;
  const callerSeen = seenMs(caller);
  return callerSeen !== null && input.nowMs - callerSeen <= MEMBER_ONLINE_MS;
}
