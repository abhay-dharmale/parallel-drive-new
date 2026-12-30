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
