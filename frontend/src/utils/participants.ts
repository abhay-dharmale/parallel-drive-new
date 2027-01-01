/**
 * participants.ts — pure roster logic for group drives (up to 5
 * devices, Phase 2 frontend). No React, no I/O: AppContext owns the
 * state, this module owns the shapes and the identity discipline.
 *
 * Wire shape (Phase 1 backend, create/join/GET/heartbeat):
 *   participants: [{ userId, displayName, role, colorIndex,
 *                    joinedAt, lastSeenAt }]
 *   maxParticipants: 2..5
 * Legacy partner* fields remain the first other member, so the
 * 2-device UI keeps working untouched; the roster is additive.
 *
 * Identity discipline (selector/perf): merging a fresh roster must
 * reuse the previous record object for every member whose wire
 * fields did not change, and return the previous array itself when
 * nothing changed — with four fix streams landing, a naive rebuild
 * would re-render every roster consumer on every heartbeat.
 */
import { staleAfterMs } from './partnerRoute';
import type { ProximityResult } from './proximity';

export type ParticipantRole = 'host' | 'member';

/** One roster entry exactly as the backend sends it. */
export interface RosterEntry {
  userId: string;
  displayName: string;
  role: ParticipantRole;
  colorIndex: number;
  joinedAt: string | null;
  lastSeenAt: string | null;
}

/**
 * A roster entry plus the live per-member fix state this device has
 * received for them. `lastFixAt` is when the fix was TAKEN (sender
 * timestamp / persisted-row time), never receipt time — freshness
 * derives from it, exactly like the legacy partner fields.
 */
export interface ParticipantRecord extends RosterEntry {
  location: { latitude: number; longitude: number } | null;
  lastFixAt: number | null;
  proximity: ProximityResult | null;
  locationMocked: boolean;
  speedMps: number | null;
  headingDeg: number | null;
  /** Their phone's own error estimate; null = not reported. */
  accuracyM: number | null;
}

export const MIN_PARTICIPANTS = 2;
export const MAX_PARTICIPANTS = 5;
export const DEFAULT_MAX_PARTICIPANTS = 2;
export const MAX_PARTICIPANT_OPTIONS = [2, 3, 4, 5] as const;

/** Freshness thresholds, identical to the legacy partner truth. */
export const PARTICIPANT_STALE_MS = 15_000;
export const PARTICIPANT_PAUSE_MS = 60_000;
export const PARTICIPANT_OFFLINE_MS = 120_000;

/**
 * Consent copy: exact coordinates ARE shared with the whole group
 * (every member's phone receives them; the UI shows distance and
 * direction). One string, reused at create/join/waiting/privacy so
 * the surfaces can never drift apart again.
 */
export const GROUP_LOCATION_CONSENT =
  'Everyone in this drive can see your exact live location while the drive is active. Only share the code with people you trust.';
export const GROUP_LOCATION_CONSENT_SHORT =
  'Your exact live location is shared with everyone in this drive.';

/**
 * Member colours by server-stable colorIndex. Index 0/1 read mint
 * (the existing partner look) for whoever is the legacy partner;
 * see participantColor for the override that keeps 2-device drives
 * pixel-identical. Amber stays reserved for my meet journey and
 * cobalt for me, so neither appears here.
 */
export const PARTICIPANT_COLORS = [
  '#10B981', // 0 mint (host, when seen by a guest)
  '#8B5CF6', // 1 violet
  '#F43F5E', // 2 rose
  '#06B6D4', // 3 cyan
  '#84CC16', // 4 lime
] as const;

export const PARTICIPANT_COLORS_DARK = [
  '#5CE0A8',
  '#C4B5FD',
  '#FDA4AF',
  '#67E8F9',
  '#BEF264',
] as const;

/**
 * Colour for one member as seen from this device. The legacy
 * partner (first other member) is always mint — that is today's
 * 2-driver look, and it stays stable when a group grows around the
 * pair. Everyone else takes their colorIndex colour, which is
 * distinct within any one device's view.
 */
export function participantColor(
  record: Pick<RosterEntry, 'colorIndex'>,
  opts: { isLegacyPartner?: boolean; isDark?: boolean } = {}
): string {
  const palette = opts.isDark ? PARTICIPANT_COLORS_DARK : PARTICIPANT_COLORS;
  if (opts.isLegacyPartner) return palette[0];
  const idx = Math.min(
    palette.length - 1,
    Math.max(0, Math.trunc(record.colorIndex) || 0)
  );
  return palette[idx];
}

export function clampMaxParticipants(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_MAX_PARTICIPANTS;
  }
  return Math.min(
    MAX_PARTICIPANTS,
    Math.max(MIN_PARTICIPANTS, Math.trunc(raw))
  );
}

function asIsoOrNull(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Normalise an untrusted roster array (server JSON) into join
 * order: joinedAt, then colour slot. Malformed entries drop,
 * duplicates by userId collapse to the first occurrence. Order is
 * stable for the life of the drive — rows never re-sort under a
 * finger.
 */
export function normalizeRosterEntries(raw: unknown): RosterEntry[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: RosterEntry[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    const userId = typeof e.userId === 'string' ? e.userId : '';
    if (!userId || seen.has(userId)) continue;
    seen.add(userId);
    out.push({
      userId,
      displayName:
        typeof e.displayName === 'string' && e.displayName.trim()
          ? e.displayName.trim().slice(0, 30)
          : 'Driver',
      role: e.role === 'host' ? 'host' : 'member',
      colorIndex:
        typeof e.colorIndex === 'number' && Number.isInteger(e.colorIndex)
          ? Math.min(4, Math.max(0, e.colorIndex))
          : out.length,
      joinedAt: asIsoOrNull(e.joinedAt),
      lastSeenAt: asIsoOrNull(e.lastSeenAt),
    });
  }
  return out.sort((a, b) => {
    const aMs = a.joinedAt ? new Date(a.joinedAt).getTime() : 0;
    const bMs = b.joinedAt ? new Date(b.joinedAt).getTime() : 0;
    if (aMs !== bMs) return aMs - bMs;
    return a.colorIndex - b.colorIndex;
  });
}

/**
 * Synthesise the roster a legacy 2-driver session implies, for
 * responses from a backend that does not send participants[] yet.
 * Creator is host (colour 0), first joiner member (colour 1).
 */
export function legacyRosterEntries(args: {
  creatorId?: string | null;
  creatorName?: string | null;
  partnerId?: string | null;
  partnerName?: string | null;
}): RosterEntry[] {
  const out: RosterEntry[] = [];
  if (args.creatorId) {
    out.push({
      userId: args.creatorId,
      displayName: args.creatorName?.trim() || 'Driver',
      role: 'host',
      colorIndex: 0,
      joinedAt: null,
      lastSeenAt: null,
    });
  }
  if (args.partnerId && args.partnerId !== args.creatorId) {
    out.push({
      userId: args.partnerId,
      displayName: args.partnerName?.trim() || 'Driver',
      role: 'member',
      colorIndex: 1,
      joinedAt: null,
      lastSeenAt: null,
    });
  }
  return out;
}

function blankRecord(entry: RosterEntry): ParticipantRecord {
  return {
    ...entry,
    location: null,
    lastFixAt: null,
    proximity: null,
    locationMocked: false,
    speedMps: null,
    headingDeg: null,
    accuracyM: null,
  };
}

function wireFieldsEqual(a: RosterEntry, b: RosterEntry): boolean {
  return (
    a.userId === b.userId &&
    a.displayName === b.displayName &&
    a.role === b.role &&
    a.colorIndex === b.colorIndex &&
    a.joinedAt === b.joinedAt &&
    a.lastSeenAt === b.lastSeenAt
  );
}

/**
 * Merge a fresh roster into the records we hold. Live fix state
 * (location/freshness/proximity) survives for members who stay;
 * departed members drop; unchanged members keep their object
 * identity; a no-change merge returns the previous array itself so
 * selector subscribers see no change at all.
 */
export function mergeRosterRecords(
  prev: ParticipantRecord[],
  entries: RosterEntry[]
): ParticipantRecord[] {
  const prevById = new Map(prev.map((r) => [r.userId, r]));
  let changed = entries.length !== prev.length;
  const next = entries.map((entry, i) => {
    const existing = prevById.get(entry.userId);
    if (!existing) {
      changed = true;
      return blankRecord(entry);
    }
    if (prev[i]?.userId !== entry.userId) changed = true;
    if (wireFieldsEqual(existing, entry)) return existing;
    changed = true;
    return { ...existing, ...entry };
  });
  return changed ? next : prev;
}

export interface ParticipantFix {
  latitude: number;
  longitude: number;
  fixAt: number;
  proximity?: ProximityResult | null;
  mocked?: boolean;
  speedMps?: number | null;
  headingDeg?: number | null;
  accuracyM?: number | null;
}

/**
 * Apply one member's fix. Per-member watermark: a fix older than
 * the one already held (persisted-row catch-up racing a live
 * broadcast) is dropped and the previous array identity returned.
 * Only the touched record gets a new identity.
 */
export function applyParticipantFix(
  prev: ParticipantRecord[],
  userId: string,
  fix: ParticipantFix
): ParticipantRecord[] {
  const idx = prev.findIndex((r) => r.userId === userId);
  if (idx < 0) return prev;
  const record = prev[idx];
  if (record.lastFixAt != null && fix.fixAt <= record.lastFixAt) return prev;
  const next = prev.slice();
  next[idx] = {
    ...record,
    location: { latitude: fix.latitude, longitude: fix.longitude },
    lastFixAt: fix.fixAt,
    proximity: fix.proximity ?? record.proximity,
    locationMocked:
      typeof fix.mocked === 'boolean' ? fix.mocked : record.locationMocked,
    speedMps: fix.speedMps ?? null,
    headingDeg: fix.headingDeg ?? null,
    accuracyM: fix.accuracyM ?? null,
  };
  return next;
}

/** Everyone except me, in join order. */
export function otherParticipants(
  records: ParticipantRecord[],
  myUserId: string | null | undefined
): ParticipantRecord[] {
  return records.filter((r) => r.userId !== myUserId);
}

/** The legacy partner: first other member in join order. */
export function firstOtherParticipant(
  records: ParticipantRecord[],
  myUserId: string | null | undefined
): ParticipantRecord | null {
  return otherParticipants(records, myUserId)[0] ?? null;
}

export function isHostParticipant(
  records: ParticipantRecord[],
  myUserId: string | null | undefined
): boolean {
  if (!myUserId) return false;
  return records.some((r) => r.userId === myUserId && r.role === 'host');
}

/**
 * Sender-binding set: every other roster member. Broadcast handlers
 * accept a sender only if they are in this set (or are the legacy
 * partner during the pre-roster window) — unknown senders fail
 * closed, exactly as the 2-driver binding did.
 */
export function rosterSenderSet(
  records: ParticipantRecord[],
  myUserId: string | null | undefined
): Set<string> {
  const set = new Set<string>();
  for (const r of records) {
    if (r.userId !== myUserId) set.add(r.userId);
  }
  return set;
}

export function isRosterSender(
  senderSet: ReadonlySet<string>,
  senderId: unknown,
  myUserId: string | null | undefined
): boolean {
  return (
    typeof senderId === 'string' &&
    senderId.length > 0 &&
    senderId !== myUserId &&
    senderSet.has(senderId)
  );
}

/**
 * The member the UI is currently focused on (meet/theirs target,
 * partner card). A selection that left the roster — or points at
 * me — falls back to the legacy partner, never to nobody while
 * members remain.
 */
export function resolveSelectedParticipant(
  records: ParticipantRecord[],
  selectedUserId: string | null | undefined,
  myUserId: string | null | undefined
): ParticipantRecord | null {
  if (selectedUserId && selectedUserId !== myUserId) {
    const found = records.find((r) => r.userId === selectedUserId);
    if (found) return found;
  }
  return firstOtherParticipant(records, myUserId);
}

export type ParticipantFreshness =
  | 'none'
  | 'live'
  | 'stale'
  | 'paused'
  | 'offline';

/** Fix-based freshness, same thresholds as the legacy partner. */
export function participantFreshness(
  record: Pick<ParticipantRecord, 'lastFixAt'> & { speedMps?: number | null },
  nowMs: number
): ParticipantFreshness {
  if (record.lastFixAt == null || !Number.isFinite(record.lastFixAt)) {
    return 'none';
  }
  const age = nowMs - record.lastFixAt;
  if (age <= staleAfterMs(record.speedMps)) return 'live';
  if (age <= PARTICIPANT_PAUSE_MS) return 'stale';
  if (age <= PARTICIPANT_OFFLINE_MS) return 'paused';
  return 'offline';
}

/** Puck shows only while the fix is at most offline-old. */
export function participantPuckVisible(
  record: ParticipantRecord,
  nowMs: number
): boolean {
  if (!record.location) return false;
  const f = participantFreshness(record, nowMs);
  return f !== 'offline' && f !== 'none';
}

export function distanceMetersBetween(
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number }
): number {
  const R = 6371000;
  const dLat = ((b.latitude - a.latitude) * Math.PI) / 180;
  const dLng = ((b.longitude - a.longitude) * Math.PI) / 180;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((a.latitude * Math.PI) / 180) *
      Math.cos((b.latitude * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

/**
 * Metres to the nearest other driver: sets how often I send my
 * position. `latest` overrides one member's stored position with a
 * distance measured just now.
 */
export function nearestGapMeters(
  me: { latitude: number; longitude: number } | null | undefined,
  others: readonly Pick<ParticipantRecord, 'userId' | 'location'>[],
  latest?: { userId: string | null; gapM: number } | null
): number | null {
  let nearest = latest ? latest.gapM : Infinity;
  if (me) {
    for (const member of others) {
      if (!member.location || member.userId === latest?.userId) continue;
      nearest = Math.min(nearest, distanceMetersBetween(me, member.location));
    }
  }
  return Number.isFinite(nearest) ? nearest : null;
}

export function formatParticipantDistance(meters: number): string {
  if (!Number.isFinite(meters)) return '';
  if (meters >= 1000) return `${(meters / 1000).toFixed(1)} km`;
  if (meters >= 100) return `${Math.round(meters / 10) * 10} m`;
  return `${Math.max(0, Math.round(meters))} m`;
}

/** "last seen 2m ago" / "waiting for location" for a roster row. */
export function participantLastSeenLabel(
  record: ParticipantRecord,
  nowMs: number
): string {
  if (record.lastFixAt == null) return 'waiting for location';
  const ageMs = Math.max(0, nowMs - record.lastFixAt);
  if (ageMs < 60_000) return `last seen ${Math.floor(ageMs / 1000)}s ago`;
  if (ageMs < 3_600_000) {
    return `last seen ${Math.floor(ageMs / 60_000)}m ago`;
  }
  return `last seen ${Math.floor(ageMs / 3_600_000)}h ago`;
}

/**
 * One-line group summary for the roster card header, e.g.
 * "4 drivers · nearest Ana 1.2 km · 2 live · 1 stale · 1 offline".
 * Counts cover other members only; nearest needs my location.
 */
export function rosterSummary(
  records: ParticipantRecord[],
  myUserId: string | null | undefined,
  nowMs: number,
  myLocation?: { latitude: number; longitude: number } | null
): string {
  const others = otherParticipants(records, myUserId);
  const parts: string[] = [
    `${records.length} driver${records.length === 1 ? '' : 's'}`,
  ];
  if (myLocation) {
    let nearest: { name: string; meters: number } | null = null;
    for (const r of others) {
      if (!r.location) continue;
      const meters = distanceMetersBetween(myLocation, r.location);
      if (!nearest || meters < nearest.meters) {
        nearest = { name: r.displayName, meters };
      }
    }
    if (nearest) {
      parts.push(
        `nearest ${nearest.name} ${formatParticipantDistance(nearest.meters)}`
      );
    }
  }
  let live = 0;
  let stale = 0;
  let offline = 0;
  for (const r of others) {
    const f = participantFreshness(r, nowMs);
    if (f === 'live') live += 1;
    else if (f === 'stale' || f === 'paused') stale += 1;
    else if (f === 'offline') offline += 1;
  }
  if (live) parts.push(`${live} live`);
  if (stale) parts.push(`${stale} stale`);
  if (offline) parts.push(`${offline} offline`);
  return parts.join(' · ');
}

/** True when a join/create refusal means "update the app first". */
export function isUpdateRequiredResponse(data: unknown): boolean {
  return (
    !!data &&
    typeof data === 'object' &&
    (data as { code?: unknown }).code === 'UPDATE_REQUIRED'
  );
}

/**
 * Size of a drive the server just created. A server from before group
 * drives ignores the wish and names no size: that drive holds two.
 */
export function createdDriveSize(
  wanted: number,
  answered: unknown
): { size: number; reduced: boolean } {
  const size = clampMaxParticipants(answered);
  return { size, reduced: size < wanted };
}

/** Colour index as this device shows it: the first partner is mint. */
export function seenColorIndex(
  colorIndex: number | null | undefined,
  userId: string | null | undefined,
  partnerId: string | null | undefined
): number | null {
  if (colorIndex == null) return null;
  return userId != null && userId === partnerId ? 0 : colorIndex;
}
