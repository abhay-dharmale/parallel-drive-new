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
 * from the legacy columns. On a roster-query failure the legacy
 * roster is returned (correct for every 2-driver session) and
 * the failure is logged — a heartbeat must not die because the
 * roster read hiccuped.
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
 * Fails closed on a roster-query error.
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
  if (error) {
    console.warn(
      `[participants] membership check failed for session ${session.id}: ${error.message}`
    );
    return false;
  }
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

  const { error: insertError } = await supabase
    .from('session_participants')
    .insert({
      session_id: session.id,
      user_id: userId,
      role: isCreator ? 'host' : 'member',
      color_index: isCreator ? 0 : 1,
      joined_at: isCreator
        ? session.created_at ?? nowIso
        : session.activated_at ?? session.created_at ?? nowIso,
      last_seen_at: nowIso,
    });
  if (insertError) {
    // A concurrent heartbeat/join may have healed the row first
    // (PK/colour conflict) — that is success, not an error.
    console.warn(
      `[participants] last_seen heal insert for session ${session.id}: ${insertError.message}`
    );
  }
}
