/**
 * participants.ts — pure roster logic for the 5-device Phase 1
 * foundation (no imports, unit-tested directly).
 *
 * Membership truth is the session_participants table; the legacy
 * sessions.creator_id / partner_id columns remain as a mirror
 * (partner_id = first joiner) for old apps. Every helper here
 * therefore understands both shapes: a roster row set, and a
 * legacy session row from which a roster can be synthesised when
 * participant rows do not exist yet (session created by the old
 * backend in the migration→deploy window).
 */

export type ParticipantRole = 'host' | 'member';

export interface SessionParticipant {
  userId: string;
  displayName: string;
  role: ParticipantRole;
  colorIndex: number;
  joinedAt: string | null;
  lastSeenAt: string | null;
}

export const MIN_PARTICIPANTS = 2;
export const MAX_PARTICIPANTS = 5;
export const DEFAULT_MAX_PARTICIPANTS = 2;

/**
 * Validate a create-session maxParticipants value. Absent means
 * the default (2 — today's behaviour, and what every old client
 * sends by omission). Anything present must be an integer in
 * 2..5; strings/floats are rejected rather than coerced so a
 * malformed client fails loudly instead of silently capping.
 */
export function parseMaxParticipants(
  raw: unknown
): { ok: true; value: number } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: DEFAULT_MAX_PARTICIPANTS };
  }
  if (
    typeof raw !== 'number' ||
    !Number.isInteger(raw) ||
    raw < MIN_PARTICIPANTS ||
    raw > MAX_PARTICIPANTS
  ) {
    return {
      ok: false,
      error: `maxParticipants must be an integer between ${MIN_PARTICIPANTS} and ${MAX_PARTICIPANTS}`,
    };
  }
  return { ok: true, value: raw };
}

function asIsoOrNull(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function sortRoster(roster: SessionParticipant[]): SessionParticipant[] {
  return [...roster].sort((a, b) => {
    const aMs = a.joinedAt ? new Date(a.joinedAt).getTime() : 0;
    const bMs = b.joinedAt ? new Date(b.joinedAt).getTime() : 0;
    if (aMs !== bMs) return aMs - bMs;
    return a.colorIndex - b.colorIndex;
  });
}

/**
 * Normalise a roster array coming back from the join RPC (or any
 * untrusted JSON) into the wire shape. Malformed entries are
 * dropped, duplicates by userId collapse to the first occurrence,
 * order is join order (joinedAt, then colour slot).
 */
export function normalizeRoster(raw: unknown): SessionParticipant[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: SessionParticipant[] = [];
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
  return sortRoster(out);
}

export interface LegacySessionShape {
  creator_id: string;
  partner_id: string | null;
  created_at?: string | null;
  activated_at?: string | null;
  creator_last_seen_at?: string | null;
  partner_last_seen_at?: string | null;
  creatorName?: string | null;
  partnerName?: string | null;
}

/**
 * Synthesise the roster a legacy 2-driver session row implies:
 * host (colour 0) + mirrored first joiner (colour 1) when present.
 */
export function legacyRoster(session: LegacySessionShape): SessionParticipant[] {
  const roster: SessionParticipant[] = [
    {
      userId: session.creator_id,
      displayName: session.creatorName?.trim() || 'Driver',
      role: 'host',
      colorIndex: 0,
      joinedAt: asIsoOrNull(session.created_at),
      lastSeenAt: asIsoOrNull(session.creator_last_seen_at),
    },
  ];
  if (session.partner_id) {
    roster.push({
      userId: session.partner_id,
      displayName: session.partnerName?.trim() || 'Driver',
      role: 'member',
      colorIndex: 1,
      joinedAt: asIsoOrNull(session.activated_at) ?? asIsoOrNull(session.created_at),
      lastSeenAt: asIsoOrNull(session.partner_last_seen_at),
    });
  }
  return roster;
}

/**
 * Merge DB roster rows with the legacy mirror: rows win, but a
 * host/first-joiner missing from the table (old-backend window)
 * is synthesised so the roster is never missing a known member.
 */
export function mergeRoster(
  rows: SessionParticipant[],
  session: LegacySessionShape
): SessionParticipant[] {
  const byId = new Map<string, SessionParticipant>();
  for (const row of rows) byId.set(row.userId, row);
  for (const legacy of legacyRoster(session)) {
    if (!byId.has(legacy.userId)) byId.set(legacy.userId, legacy);
  }
  return sortRoster([...byId.values()]);
}

export function isRosterMember(
  roster: SessionParticipant[],
  userId: string
): boolean {
  return roster.some((p) => p.userId === userId);
}

// ─── Phase 2: group capability gate, host succession, end rights ──

/**
 * Capability a client declares when it can render a >2 roster
 * (every member who receives its exact location is visible).
 * Old apps send nothing, so absence is the old-app signal — no
 * version floor is defined yet, and a bare version string does
 * NOT count: only this capability (or the boolean alias) proves
 * the client understands group sessions.
 */
export const GROUP_SESSIONS_CAPABILITY = 'group_sessions_v1';

export function supportsGroupSessions(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const b = body as Record<string, unknown>;
  if (b.supportsGroupSessions === true) return true;
  const caps = b.clientCapabilities;
  return (
    Array.isArray(caps) &&
    caps.some((c) => c === GROUP_SESSIONS_CAPABILITY)
  );
}

/**
 * Old-app gate: a client without the group capability must never
 * create or join a >2 session — it would share its exact
 * location with members its UI cannot show. 2-driver sessions
 * are unaffected (every old client keeps working there).
 */
export function groupCapabilityRefusal(input: {
  maxParticipants: number;
  supportsGroup: boolean;
}): 'UPDATE_REQUIRED' | null {
  return input.maxParticipants > DEFAULT_MAX_PARTICIPANTS && !input.supportsGroup
    ? 'UPDATE_REQUIRED'
    : null;
}

/** Host = roster role 'host', with the creator mirror as fallback. */
export function isSessionHost(
  roster: SessionParticipant[],
  userId: string,
  creatorId?: string | null
): boolean {
  if (creatorId && creatorId === userId) return true;
  return roster.some((p) => p.userId === userId && p.role === 'host');
}

/**
 * Presence windows for host-silence decisions (2026-12-30). A
 * member counts as online while their heartbeat (20s cadence) is
 * no older than the roster's offline threshold; the host counts
 * as silent once no heartbeat has landed for 10 minutes — long
 * enough to ride out a tunnel, short enough that the drive can
 * still be extended before its lease runs out.
 */
export const MEMBER_ONLINE_MS = 2 * 60 * 1000;
export const HOST_SILENT_MS = 10 * 60 * 1000;

export function isMemberOnline(
  participant: Pick<SessionParticipant, 'lastSeenAt'> | null | undefined,
  nowMs: number
): boolean {
  const seenMs = participant?.lastSeenAt
    ? new Date(participant.lastSeenAt).getTime()
    : NaN;
  return Number.isFinite(seenMs) && nowMs - seenMs <= MEMBER_ONLINE_MS;
}

/**
 * Stand-in extend: S28 keeps extend/schedule-end host-only, with
 * one exception — when the host has been silent for over
 * HOST_SILENT_MS, an online member may extend (keep_6h only;
 * schedule-end stays host-only). Unknown host presence fails
 * closed: no last_seen, no stand-in.
 */
export const STAND_IN_EXTEND_WINDOW_MS = 30 * 60 * 1000;

export function canStandInExtend(input: {
  roster: SessionParticipant[];
  hostId: string;
  userId: string;
  nowMs: number;
  /** When the drive currently ends. A stand-in may only extend
   *  inside the prompt window (last 30 minutes): earlier, the
   *  host may still return, and repeated stand-in taps from
   *  several phones must not stack 6 hours each. */
  endsAtMs?: number | null;
}): boolean {
  if (
    input.endsAtMs !== undefined &&
    (input.endsAtMs === null ||
      input.endsAtMs - input.nowMs > STAND_IN_EXTEND_WINDOW_MS ||
      input.endsAtMs <= input.nowMs)
  ) {
    return false;
  }
  if (input.userId === input.hostId) return false;
  const host = input.roster.find((p) => p.userId === input.hostId);
  const caller = input.roster.find((p) => p.userId === input.userId);
  if (!host || !caller) return false;
  const hostSeenMs = host.lastSeenAt ? new Date(host.lastSeenAt).getTime() : NaN;
  if (!Number.isFinite(hostSeenMs)) return false;
  if (input.nowMs - hostSeenMs <= HOST_SILENT_MS) return false;
  return isMemberOnline(caller, input.nowMs);
}

/**
 * Host successor when the host leaves: the longest-present
 * ONLINE remaining member, so the drive is handed to a phone
 * that is actually there; when nobody is online, the
 * longest-present member (previous behaviour). Join order is
 * (joinedAt, colour slot), the roster presentation order. The
 * leave_session RPC implements the same rule in SQL.
 */
export function pickHostSuccessor(
  roster: SessionParticipant[],
  leavingUserId: string,
  nowMs: number = Date.now()
): SessionParticipant | null {
  const remaining = sortRoster(roster.filter((p) => p.userId !== leavingUserId));
  return remaining.find((p) => isMemberOnline(p, nowMs)) ?? remaining[0] ?? null;
}

/**
 * End-for-all rights. In a group (>2) session only the host may
 * end the drive for everyone; members leave instead. A legacy
 * 2-driver session keeps today's behaviour — either participant
 * may end it — because old apps have no leave action and their
 * End button must keep working.
 */
export function canEndForAll(input: {
  maxParticipants: number;
  isParticipant: boolean;
  isHost: boolean;
}): boolean {
  if (!input.isParticipant) return false;
  if (input.maxParticipants > DEFAULT_MAX_PARTICIPANTS) return input.isHost;
  return true;
}

/** Strict { locked: boolean } body for the join-lock endpoint. */
export function parseJoinLockBody(
  body: unknown
): { ok: true; locked: boolean } | { ok: false; error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'locked (boolean) is required' };
  }
  const locked = (body as Record<string, unknown>).locked;
  if (typeof locked !== 'boolean') {
    return { ok: false, error: 'locked (boolean) is required' };
  }
  return { ok: true, locked };
}

/** First other member in join order — the legacy "partner". */
export function firstOtherMember(
  roster: SessionParticipant[],
  selfId: string
): SessionParticipant | null {
  return roster.find((p) => p.userId !== selfId) ?? null;
}

/**
 * Legacy partner* heartbeat fields, preserved for old clients:
 * the first other member, connected only while the drive is
 * active. For a 2-driver session this is exactly the old
 * behaviour for both creator and partner.
 */
export function legacyPartnerFields(
  roster: SessionParticipant[],
  selfId: string,
  status: string
): {
  partnerId: string | null;
  partnerName: string | null;
  partnerConnected: boolean;
} {
  const other = firstOtherMember(roster, selfId);
  return {
    partnerId: other ? other.userId : null,
    partnerName: other ? other.displayName : null,
    partnerConnected: Boolean(other) && status === 'active',
  };
}

/**
 * Music snapshot authority: the selector/lease holder the client
 * claims, but only when that claim names an actual participant;
 * otherwise the authenticated actor (the selector posting their
 * own selection). Never silently the creator — that was the
 * split-brain this phase fixes.
 */
export function resolveMusicAuthority(input: {
  claimed: unknown;
  actorId: string;
  isParticipant: (userId: string) => boolean;
}): string {
  const claimed = typeof input.claimed === 'string' ? input.claimed : '';
  if (claimed && input.isParticipant(claimed)) return claimed;
  return input.actorId;
}

/**
 * True when a Supabase/PostgREST error means the Phase 1
 * migration has not been applied yet (missing table/column/RPC),
 * as opposed to a genuine database failure. The join/create
 * routes answer these with an honest 503 MIGRATION_PENDING
 * instead of a misleading generic error — and never fall back to
 * a non-atomic join.
 */
export function isMigrationMissingError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { code?: unknown; message?: unknown };
  const code = typeof e.code === 'string' ? e.code : '';
  // 42P01 undefined_table, 42703 undefined_column,
  // 42883 undefined_function, PGRST202 RPC not in schema cache,
  // PGRST204 column not in schema cache, PGRST205 table not in cache.
  if (['42P01', '42703', '42883', 'PGRST202', 'PGRST204', 'PGRST205'].includes(code)) {
    return true;
  }
  const message = typeof e.message === 'string' ? e.message.toLowerCase() : '';
  return (
    (message.includes('join_session_by_code') ||
      message.includes('leave_session') ||
      message.includes('end_session_for_all') ||
      message.includes('set_joins_locked') ||
      message.includes('rotate_session_code') ||
      message.includes('session_participants') ||
      message.includes('max_participants') ||
      message.includes('joins_locked')) &&
    (message.includes('does not exist') ||
      message.includes('could not find') ||
      message.includes('schema cache'))
  );
}
