/**
 * sessionParticipants.ts — central roster lookup for session
 * routes (5-device Phase 1).
 *
 * One place answers "who is in this session" and "is this user a
 * participant", replacing the creator_id/partner_id comparisons
 * that were repeated per route. The legacy columns remain a fast
 * path + fallback: creator and mirrored first joiner are members
 * without a query (the overwhelmingly common 2-driver case, and
 * sessions created by the old backend before their participant
 * rows exist); anyone else is checked against the roster table.
 */

import supabase from './supabaseClient';
import {
  LegacySessionShape,
  SessionParticipant,
  legacyRoster,
  mergeRoster,
} from '../lib/participants';
import { UpstreamUnavailableError } from '../lib/upstreamError';

export interface SessionMembershipShape extends LegacySessionShape {
  id: string;
  status?: string;
  max_participants?: number | null;
}

function embeddedDisplayName(embed: unknown): string | null {
  if (!embed) return null;
  const record = (Array.isArray(embed) ? embed[0] : embed) as
    | { display_name?: string | null }
    | undefined;
  return record?.display_name ?? null;
}

/**
 * Full roster in join order. DB rows win; a host/first-joiner
 * missing from the table (old-backend window) is synthesised
 * from the legacy columns. On a roster-query failure a 2-driver
 * session falls back to the legacy roster (it is complete there).
 * A group session throws instead: the legacy pair would tell every
 * phone that members 3-5 are gone.
 */
export async function fetchRoster(
  session: SessionMembershipShape & {
    creator?: unknown;
    partner?: unknown;
  }
): Promise<SessionParticipant[]> {
  const legacyShape: LegacySessionShape = {
    ...session,
    creatorName: session.creatorName ?? embeddedDisplayName(session.creator),
    partnerName: session.partnerName ?? embeddedDisplayName(session.partner),
  };
  const { data, error } = await supabase
    .from('session_participants')
    .select(
      `user_id, role, color_index, joined_at, last_seen_at,
       user:users!session_participants_user_id_fkey(display_name)`
    )
    .eq('session_id', session.id)
    .order('joined_at', { ascending: true })
    .order('color_index', { ascending: true });

  if (error) {
    if ((session.max_participants ?? 2) > 2) {
      throw new UpstreamUnavailableError('roster', error);
    }
    console.warn(
      `[participants] roster fetch failed for session ${session.id}: ${error.message} (legacy roster fallback)`
    );
    return legacyRoster(legacyShape);
  }

  const rows: SessionParticipant[] = (data ?? []).map((row: any) => ({
    userId: row.user_id,
    displayName: embeddedDisplayName(row.user) ?? 'Driver',
    role: row.role === 'host' ? 'host' : 'member',
    colorIndex: Number(row.color_index ?? 0),
    joinedAt: row.joined_at ?? null,
    lastSeenAt: row.last_seen_at ?? null,
  }));
  return mergeRoster(rows, legacyShape);
}

/**
 * Participant check with a legacy fast path: creator / mirrored
 * first joiner answer without a query; members 3-5 (and
 * outsiders, rate-limited upstream) hit the roster table.
 * Fails closed on a roster-query error by throwing (503): access is
 * refused without claiming the caller is not a member.
 */
export async function isSessionParticipant(
  session: { id: string; creator_id: string; partner_id: string | null },
  userId: string
): Promise<boolean> {
  if (session.creator_id === userId || session.partner_id === userId) {
    return true;
  }
  const { data, error } = await supabase
    .from('session_participants')
    .select('user_id')
    .eq('session_id', session.id)
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw new UpstreamUnavailableError('membership check', error);
  return Boolean(data);
}

/**
 * Stamp the caller's participant last_seen_at (heartbeat). A
 * missing row for a legacy member (old-backend window) is
 * materialised; members 3-5 always have a row from the join RPC.
 * Best-effort: failures are logged, never thrown into the
 * heartbeat response (legacy session fields still update).
 */
export async function touchParticipantLastSeen(
  session: SessionMembershipShape,
  userId: string,
  nowIso: string
): Promise<void> {
  const { data, error } = await supabase
    .from('session_participants')
    .update({ last_seen_at: nowIso })
    .eq('session_id', session.id)
    .eq('user_id', userId)
    .select('user_id');
  if (error) {
    console.warn(
      `[participants] last_seen update failed for session ${session.id}: ${error.message}`
    );
    return;
  }
  if (data && data.length > 0) return;

  const isCreator = session.creator_id === userId;
  const isPartner = session.partner_id === userId;
  if (!isCreator && !isPartner) return; // not a legacy member; nothing to heal

  // Healed from the CURRENT session row, never from this request's
  // snapshot: the row may be missing because the caller just left,
  // and inserting it back would resurrect them on every phone.
  const { error: healError } = await supabase.rpc('heal_session_roster', {
    p_session_id: session.id,
  });
  if (healError) {
    console.warn(
      `[participants] roster heal for session ${session.id}: ${healError.message}`
    );
  }
}
