import { Router, Request, Response } from 'express';
import { withAsyncErrors, bodyString } from '../lib/asyncRoutes';
import { sanitizeSongMetadata, snapshotIdentity, parseMusicStateBody } from '../lib/musicMetadata';
import supabase from '../services/supabaseClient';
import { requireAuth } from '../middleware/auth';
import {
  sessionLimiter,
  sessionActionLimiter,
  sessionSafetyLimiter,
  joinLimiter,
  createLimiter,
} from '../middleware/rateLimit';
import { recordProGraceOnLeave, sessionProGrant } from '../services/proAccess';
import {
  parseMaxParticipants,
  normalizeRoster,
  legacyPartnerFields,
  resolveMusicAuthority,
  isMigrationMissingError,
  supportsGroupSessions,
  groupCapabilityRefusal,
  parseJoinLockBody,
  canStandInExtend,
} from '../lib/participants';
import {
  fetchRoster,
  isSessionParticipant,
  touchParticipantLastSeen,
} from '../services/sessionParticipants';
import {
  destinationCooldown,
  isMissingGroupSemanticsColumn,
  normalizeVoteTally,
  tallyProposalVotes,
  type ProposalVoteTally,
} from '../lib/groupSemantics';
import { expireSessionIfDue } from '../services/sessionExpiry';
import { maxExpiryMs as sessionMaxExpiryMs } from '../lib/sessionExpiry';
import { assertLookupAnswered, failureStatus } from '../lib/upstreamError';
import { randomInt } from 'crypto';
import redisService from '../services/redisService';

// Async handler failures reach the global error handler (lib/asyncRoutes).
const router = withAsyncErrors(Router());
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.param('id', (_req: Request, res: Response, next, rawId: string) => {
  if (!UUID_REGEX.test(String(rawId))) {
    res.status(400).json({ error: 'Invalid session ID format', code: 'VALIDATION_ERROR' });
    return;
  }
  next();
});










// ─── Helpers ─────────────────────────────────────────────────────────────────

function sanitizeDisplayName(name: string): string {
  return name
    .replace(/<[^>]*>/g, '')       // strip HTML tags
    .replace(/[<>"'`]/g, '')       // strip remaining angle brackets + quotes
    .replace(/[\x00-\x1F\x7F]/g, '') // strip control characters
    .trim()
    .slice(0, 30);
}

function generateCode(): string {
  // Session codes are bearer secrets (anyone with the code can join),
  // so they are drawn from the CSPRNG, not Math.random — predictable
  // codes would let an attacker enumerate likely-valid codes instead
  // of searching the full ~1-billion space.
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars[randomInt(chars.length)];
  }
  return code;
}

const UNIQUE_VIOLATION = '23505';

async function getUniqueCode(): Promise<string> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = generateCode();
    // Unique across every session, ended ones included: the column
    // is unique for as long as the row exists.
    const { data } = await supabase
      .from('sessions')
      .select('id')
      .eq('code', code)
      .limit(1)
      .maybeSingle();
    if (!data) return code;
  }
  throw new Error('Could not generate unique session code');
}

/**
 * Shared refusal mapping for the Phase 2 session RPCs
 * (leave/end/lock/rotate). Returns true when the refusal was
 * answered. NOT_HOST is distinct so the client can offer Leave
 * instead of End; nothing here leaks roster/destination data.
 */
function answerSessionRpcRefusal(res: Response, code: unknown): boolean {
  switch (code) {
    case 'NOT_FOUND':
      res.status(404).json({ error: 'Session not found', code: 'SESSION_NOT_FOUND' });
      return true;
    case 'NOT_PARTICIPANT':
      res.status(403).json({ error: 'Not a participant of this session', code: 'NOT_PARTICIPANT' });
      return true;
    case 'NOT_HOST':
      res.status(403).json({
        error: 'Only the host can do that. You can leave the drive instead.',
        code: 'NOT_HOST',
      });
      return true;
    case 'SESSION_ENDED':
      res.status(410).json({ error: 'Session has ended', code: 'SESSION_ENDED' });
      return true;
    default:
      return false;
  }
}

/** 503 when a Phase 1/2 migration object is missing, else 500. */
function answerRpcFailure(
  res: Response,
  rpcErr: { message?: string; code?: string } | null,
  label: string
): void {
  if (isMigrationMissingError(rpcErr)) {
    res.status(503).json({
      error: `${label} is temporarily unavailable`,
      code: 'MIGRATION_PENDING',
    });
    return;
  }
  res.status(500).json({ error: `${label} failed`, code: 'DB_ERROR' });
}

/**
 * Extract the display_name from an embedded users join. PostgREST
 * returns a many-to-one embed as a single OBJECT, not an array —
 * reading it as `embed[0]` silently yields undefined and every name
 * downstream collapses to the 'Driver' fallback (the creator saw
 * their own fallback name as the partner's name). Accept both shapes.
 */
function embeddedDisplayName(embed: unknown): string | null {
  if (!embed) return null;
  const record = (Array.isArray(embed) ? embed[0] : embed) as
    | { display_name?: string | null }
    | undefined;
  return record?.display_name ?? null;
}

async function upsertUser(userId: string, displayName: string): Promise<void> {
  const { error } = await supabase.from('users').upsert(
    { id: userId, display_name: displayName },
    { onConflict: 'id' }
  );
  if (error) throw new Error(`Failed to upsert user: ${error.message}`);
}

// ─── POST /api/sessions/create ────────────────────────────────────────────────
router.post(
  '/create',
  requireAuth,
  createLimiter,
  sessionLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const reqId = Math.random().toString(36).slice(2, 9);
    // Non-string fields (numbers, arrays, objects) used to throw a
    // TypeError in sanitizeDisplayName outside the try block.
    const rawName = bodyString((req.body as { displayName?: unknown } | undefined)?.displayName, 200);
    const displayName = sanitizeDisplayName(rawName);
    const userId = req.userId!;
    // Capacity: absent = 2 (every old client, today's behaviour).
    // 3-5 is accepted by the backend in Phase 1 but no UI exposes
    // it yet; the roster/join machinery is what this phase proves.
    const maxParticipants = parseMaxParticipants(
      (req.body as { maxParticipants?: unknown } | undefined)?.maxParticipants
    );
    if (!maxParticipants.ok) {
      res.status(400).json({ error: maxParticipants.error, code: 'VALIDATION_ERROR' });
      return;
    }
    // Old-app group gate (host side): a client that cannot show
    // the full roster must not create a >2 drive. Old apps never
    // send maxParticipants, so this only fires for a client that
    // asks for a group without declaring the capability.
    if (
      groupCapabilityRefusal({
        maxParticipants: maxParticipants.value,
        supportsGroup: supportsGroupSessions(req.body),
      })
    ) {
      res.status(426).json({
        error: 'Update the app to start a group drive',
        code: 'UPDATE_REQUIRED',
      });
      return;
    }

    if (!displayName || displayName.length < 1) {
      res.status(400).json({ error: 'Display name is required', code: 'VALIDATION_ERROR' });
      return;
    }
    if (displayName.length > 30) {
      res.status(400).json({ error: 'Display name must be 30 characters or less', code: 'VALIDATION_ERROR' });
      return;
    }

    try {
      // Independent round-trips in parallel: the user upsert and the
      // unique-code lookup used to run sequentially, and every serial
      // Supabase call inside this function is a full network RTT —
      // together they were a visible slice of the ~4s "Start driving"
      // spinner.
      const [, code] = await Promise.all([
        upsertUser(userId, displayName.trim()),
        getUniqueCode(),
      ]);
      // Cap concurrent waiting sessions per creator (audit Low:
      // unbounded creation fed code-guessing economics — every
      // waiting code is another live target). Three is far above
      // any real coordination pattern.
      const { count: waitingCount } = await supabase
        .from('sessions')
        .select('id', { count: 'exact', head: true })
        .eq('creator_id', userId)
        .eq('status', 'waiting')
        .gt('created_at', new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString());
      if ((waitingCount ?? 0) >= 3) {
        res.status(429).json({
          error: 'Too many waiting drives. End one before creating another.',
          code: 'TOO_MANY_WAITING_SESSIONS',
        });
        return;
      }

      const nowIso = new Date().toISOString();

      const insertSession = (sessionCode: string) =>
        supabase
          .from('sessions')
          .insert({
            code: sessionCode,
            creator_id: userId,
            status: 'waiting',
            creator_last_seen_at: nowIso,
            max_participants: maxParticipants.value,
          })
          .select('id, code, max_participants')
          .single();
      let { data: session, error: sessionError } = await insertSession(code);
      // Another create can claim the code between the check and the
      // insert: take a fresh one instead of failing the driver.
      for (let retry = 0; retry < 3 && sessionError?.code === UNIQUE_VIOLATION; retry++) {
        ({ data: session, error: sessionError } = await insertSession(await getUniqueCode()));
      }

      if (sessionError || !session) {
        console.error(`[sessions/create][${reqId}] DB insert error:`, sessionError?.message, sessionError?.code);
        if (isMigrationMissingError(sessionError)) {
          // Phase 1 migration not applied yet (apply order is
          // migration first, then backend deploy — see PR body).
          res.status(503).json({
            error: 'Session creation is temporarily unavailable',
            code: 'MIGRATION_PENDING',
          });
          return;
        }
        res.status(500).json({
          error: 'Failed to create session',
          code: sessionError?.code || 'DB_ERROR',
        });
        return;
      }

      // Host roster row. The code has not been returned yet, so
      // on failure the session row is deleted rather than leaving
      // a joinable drive with no host on the roster (the join RPC
      // would self-heal it, but failing clean is better here).
      const { error: hostError } = await supabase
        .from('session_participants')
        .insert({
          session_id: session.id,
          user_id: userId,
          role: 'host',
          color_index: 0,
          joined_at: nowIso,
          last_seen_at: nowIso,
        });
      if (hostError) {
        console.error(`[sessions/create][${reqId}] host participant insert error:`, hostError.message, hostError.code);
        await supabase.from('sessions').delete().eq('id', session.id);
        res.status(isMigrationMissingError(hostError) ? 503 : 500).json({
          error: 'Failed to create session',
          code: isMigrationMissingError(hostError) ? 'MIGRATION_PENDING' : hostError.code || 'DB_ERROR',
        });
        return;
      }

      // Codes are bearer credentials while live: log only a 2-char
      // prefix (enough to correlate a user's report) + the session id.
      console.log(`[sessions/create][${reqId}] Session created: ${session.id} (code ${session.code.slice(0, 2)}••) for user: ${userId}`);

      res.status(201).json({
        sessionId: session.id,
        code: session.code,
        userId,
        hostId: userId,
        joinsLocked: false,
        maxParticipants: session.max_participants,
        participants: [
          {
            userId,
            displayName: displayName.trim(),
            role: 'host',
            colorIndex: 0,
            joinedAt: nowIso,
            lastSeenAt: nowIso,
          },
        ],
        session: {
          id: session.id,
          code: session.code,
          status: 'waiting',
          maxParticipants: session.max_participants,
        },
      });
    } catch (err) {
      console.error(`[sessions/create][${reqId}] unexpected error:`, (err as Error).message);
      res.status(failureStatus(err)).json({ error: 'Session creation failed', code: 'INTERNAL_ERROR' });
    }
  }
);

// ─── POST /api/sessions/join ──────────────────────────────────────────────────
// Atomic via the join_session_by_code RPC (session row lock ->
// old-app group gate -> rejoin -> join-lock gate -> capacity
// check -> roster insert -> partner_id mirror -> first
// activation). There is deliberately NO non-atomic fallback: if
// the Phase 1/2 migrations have not been applied, join answers
// an honest 503 MIGRATION_PENDING instead of racing count-then-
// insert. Apply order is migrations first, then backend deploy.
// Body: { displayName, code, clientCapabilities?: string[],
// supportsGroupSessions?: boolean } — a >2 session requires the
// 'group_sessions_v1' capability (old apps send neither field).
router.post(
  '/join',
  requireAuth,
  sessionLimiter,
  joinLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const reqId = Math.random().toString(36).slice(2, 9);
    const joinBody = req.body as { displayName?: unknown; code?: unknown } | undefined;
    const rawName = bodyString(joinBody?.displayName, 200);
    const rawCode = bodyString(joinBody?.code, 32);
    const displayName = sanitizeDisplayName(rawName);
    const code = rawCode.trim().toUpperCase();
    const userId = req.userId!;

    if (!displayName || displayName.length < 1) {
      res.status(400).json({ error: 'Display name is required', code: 'VALIDATION_ERROR' });
      return;
    }
    if (!code || code.length !== 6) {
      res.status(400).json({ error: 'Invalid session code format', code: 'VALIDATION_ERROR' });
      return;
    }

    try {
      const { data: rpcRes, error: rpcErr } = await supabase.rpc(
        'join_session_by_code',
        {
          p_code: code,
          p_user_id: userId,
          p_display_name: displayName.trim(),
          p_supports_group: supportsGroupSessions(req.body),
        }
      );

      if (rpcErr || !rpcRes) {
        console.error(`[sessions/join][${reqId}] RPC error:`, rpcErr?.message, rpcErr?.code);
        if (isMigrationMissingError(rpcErr)) {
          res.status(503).json({
            error: 'Session join is temporarily unavailable',
            code: 'MIGRATION_PENDING',
          });
          return;
        }
        res.status(500).json({ error: 'Failed to join session', code: 'DB_ERROR' });
        return;
      }

      if (rpcRes.success !== true) {
        // Refusals keep today's leak profile and log line shape:
        // SESSION_FULL / SESSION_EXPIRED / own-session are
        // distinguishable as before; not-found / ended /
        // expired-active are one indistinguishable 404 with no
        // session UUID or destination.
        console.warn(
          `[sessions/join][${reqId}] REFUSED code=${code.slice(0, 2)}•• user=${userId} reason=${rpcRes.code || 'UNKNOWN'}`
        );
        switch (rpcRes.code) {
          case 'UPDATE_REQUIRED':
            // No-leak: no session id, roster, destination, or
            // capacity — only that this drive needs a newer app.
            res.status(426).json({
              error: 'Update the app to join this group drive',
              code: 'UPDATE_REQUIRED',
            });
            return;
          case 'JOINS_LOCKED':
            res.status(403).json({
              error: 'The host has locked new joins for this drive',
              code: 'JOINS_LOCKED',
            });
            return;
          case 'SESSION_FULL':
            res.status(409).json({ error: 'Session is already full', code: 'SESSION_FULL' });
            return;
          case 'SESSION_EXPIRED':
            res.status(410).json({ error: 'Session expired — create a new session', code: 'SESSION_EXPIRED' });
            return;
          case 'CANNOT_JOIN_OWN_SESSION':
            res.status(400).json({ error: 'Cannot join your own session', code: 'CANNOT_JOIN_OWN_SESSION' });
            return;
          default:
            res.status(404).json({ error: 'Session not found or already started', code: 'SESSION_NOT_FOUND' });
            return;
        }
      }

      const participants = normalizeRoster(rpcRes.participants);
      const legacy = legacyPartnerFields(participants, userId, rpcRes.status);

      console.log(
        `[sessions/join][${reqId}] User ${userId} ${rpcRes.rejoined ? 'rejoined' : 'joined'} session ${rpcRes.sessionId} (code ${code.slice(0, 2)}••, ${participants.length}/${rpcRes.maxParticipants})`
      );

      res.status(200).json({
        sessionId: rpcRes.sessionId,
        userId,
        creatorId: rpcRes.creatorId,
        hostId: rpcRes.hostId ?? rpcRes.creatorId,
        joinsLocked: Boolean(rpcRes.joinsLocked),
        // Legacy field: first other member (the creator for the
        // first joiner — exactly what old clients expect).
        partnerName: legacy.partnerName ?? 'Driver',
        status: rpcRes.status,
        rejoined: Boolean(rpcRes.rejoined),
        maxParticipants: rpcRes.maxParticipants,
        participants,
        activatedAt: rpcRes.activatedAt,
        leaseExpiresAt: rpcRes.leaseExpiresAt,
        maxExpiresAt: rpcRes.maxExpiresAt,
        // Authoritative destination (set before the joiner arrived, if any).
        destinationName: rpcRes.destinationName ?? null,
        destinationLat: rpcRes.destinationLat ?? null,
        destinationLng: rpcRes.destinationLng ?? null,
        destinationVersion: Number(rpcRes.destinationVersion ?? 0),
      });
    } catch (err) {
      console.error(`[sessions/join][${reqId}] unexpected error:`, (err as Error).message);
      res.status(failureStatus(err)).json({ error: 'Failed to join session', code: 'INTERNAL_ERROR' });
    }
  }
);

// ─── GET /api/sessions/:id ────────────────────────────────────────────────────
router.get(
  '/:id',
  requireAuth,
  sessionLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const { id } = req.params;
    const userId = req.userId!;

    try {
      const sessionSelect = async (withAttribution: boolean, withGroupCols = true): Promise<any> =>
        supabase
          .from('sessions')
          .select(
            (withGroupCols
              ? withAttribution
                ? `id, code, status, creator_id, partner_id, max_participants, joins_locked, created_at,
                   activated_at, lease_expires_at, max_expires_at, scheduled_end_at,
                   checkin_id, creator_last_seen_at, partner_last_seen_at, termination_reason,
                   destination_version, destination_name, destination_lat, destination_lng,
                   destination_set_by, destination_set_at,
                   creator:users!sessions_creator_id_fkey(display_name),
                   partner:users!sessions_partner_id_fkey(display_name)`
                : `id, code, status, creator_id, partner_id, max_participants, joins_locked, created_at,
                   activated_at, lease_expires_at, max_expires_at, scheduled_end_at,
                   checkin_id, creator_last_seen_at, partner_last_seen_at, termination_reason,
                   destination_version, destination_name, destination_lat, destination_lng,
                   creator:users!sessions_creator_id_fkey(display_name),
                   partner:users!sessions_partner_id_fkey(display_name)`
              : `id, code, status, creator_id, partner_id, created_at,
                 activated_at, lease_expires_at, max_expires_at, scheduled_end_at,
                 checkin_id, creator_last_seen_at, partner_last_seen_at, termination_reason,
                 destination_version, destination_name, destination_lat, destination_lng,
                 creator:users!sessions_creator_id_fkey(display_name),
                 partner:users!sessions_partner_id_fkey(display_name)`
            // Union of select strings defeats supabase-js's
            // type-level parser; runtime shape is checked below.
            ) as any
          )
          .eq('id', id)
          .single();
      let { data: session, error } = await sessionSelect(true, true);
      if (error && isMissingGroupSemanticsColumn(error)) {
        // Phase 3B migration not applied yet: drop attribution cols.
        ({ data: session, error } = await sessionSelect(false, true));
      }
      if (error && isMigrationMissingError(error)) {
        // Phase 1/2 migration not applied yet: legacy 2-driver shape.
        ({ data: session, error } = await sessionSelect(false, false));
      }

      assertLookupAnswered(error, 'session');
      if (error || !session) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }

      if (!(await isSessionParticipant(session, userId))) {
        res.status(403).json({ error: 'Not a participant of this session' });
        return;
      }

      const now = Date.now();

      // Lazy expiry (2h waiting window, lease, schedule, 24h cap).
      const wasWaiting = session.status === 'waiting';
      if (session.status !== 'ended' && (await expireSessionIfDue(session, Date.now())) && wasWaiting) {
        res.status(410).json({ error: 'Session expired — create a new session', status: 'ended' });
        return;
      }

      // R3-5: an ended session answers status only — code,
      // destination and names are not readable indefinitely by
      // ex-participants. Clients only need status + reason here
      // (recovery purge / reconcile ended path).
      if (session.status === 'ended') {
        res.json({
          id: session.id,
          status: session.status,
          creatorId: session.creator_id,
          partnerId: session.partner_id,
          terminationReason: session.termination_reason,
        });
        return;
      }

      // Roster for new clients. Legacy partnerId/partnerName keep
      // their exact old meaning here (the mirrored first joiner —
      // the old app derives "my partner" from creatorId/partnerId
      // itself); heartbeat/join legacy fields are first-other.
      const participants = await fetchRoster(session);
      res.json({
        id: session.id,
        code: session.code,
        status: session.status,
        creatorId: session.creator_id,
        partnerId: session.partner_id,
        creatorName: embeddedDisplayName(session.creator) ?? 'Driver',
        partnerName: embeddedDisplayName(session.partner),
        hostId: session.creator_id,
        joinsLocked: Boolean((session as any).joins_locked),
        maxParticipants: session.max_participants ?? 2,
        participants,
        destinationVersion: Number(session.destination_version ?? 0),
        destinationName: session.destination_name ?? null,
        destinationLat: (session as any).destination_lat ?? null,
        destinationLng: (session as any).destination_lng ?? null,
        destinationSetBy: (session as any).destination_set_by ?? null,
        destinationSetAt: (session as any).destination_set_at ?? null,
        activatedAt: session.activated_at,
        leaseExpiresAt: session.lease_expires_at,
        maxExpiresAt: session.max_expires_at,
        scheduledEndAt: session.scheduled_end_at,
        checkinId: session.checkin_id,
        creatorLastSeenAt: session.creator_last_seen_at,
        partnerLastSeenAt: session.partner_last_seen_at,
        terminationReason: session.termination_reason,
      });
    } catch (err) {
      console.error('[sessions/get] error:', (err as Error).message);
      res.status(failureStatus(err)).json({ error: 'Failed to fetch session' });
    }
  }
);

// ─── GET /api/sessions/:id/pro-grant ──────────────────────────────────────────
// Server-verified partner Pro grant (audit R3-1). The pro_status
// broadcast is only a hint to call this; authority is the webhook-fed
// pro_entitlements table. Participant-checked like every session
// route; answers boolean + capped expiry over authenticated TLS.
router.get(
  '/:id/pro-grant',
  requireAuth,
  sessionLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const { id } = req.params;
    const userId = req.userId!;
    try {
      const { data: session, error } = await supabase
        .from('sessions')
        .select('id, creator_id, partner_id, status, max_expires_at')
        .eq('id', id)
        .single();
      assertLookupAnswered(error, 'session');
      if (error || !session) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }
      if (!(await isSessionParticipant(session, userId))) {
        res.status(403).json({ error: 'Not a participant of this session' });
        return;
      }
      // Group Pro (Phase 3A): any roster member's Pro covers the
      // group; payer-leaves grace is decided inside sessionProGrant.
      const roster = await fetchRoster(session);
      const grant = await sessionProGrant(
        session,
        userId,
        Date.now(),
        roster.map((member) => member.userId)
      );
      res.setHeader('Cache-Control', 'private, no-store');
      res.json({
        granted: grant.granted,
        expiresAtMs: grant.expiresAtMs,
        source: grant.source,
        enforced: grant.enforced,
        verifiedAtMs: Date.now(),
      });
    } catch (err) {
      console.error('[sessions/pro-grant] error:', (err as Error).message);
      res.status(failureStatus(err)).json({ error: 'Failed to verify Pro grant' });
    }
  }
);

// ─── POST /api/sessions/:id/heartbeat ─────────────────────────────────────────
router.post(
  '/:id/heartbeat',
  requireAuth,
  sessionLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const { id } = req.params;
    const userId = req.userId!;

    try {
      const heartbeatSelect = async (withGroupCols: boolean): Promise<any> =>
        supabase
          .from('sessions')
          // Both display names ride the same round-trip as an embed
          // (was a separate users lookup on every heartbeat: 3 → 2 DB
          // calls per heartbeat, the app's highest-volume request).
          .select(
            (withGroupCols
              ? `id, creator_id, partner_id, max_participants, joins_locked, status, created_at, activated_at, lease_expires_at, max_expires_at, scheduled_end_at, checkin_id, termination_reason, creator_last_seen_at, partner_last_seen_at,
                 creator:users!sessions_creator_id_fkey(display_name),
                 partner:users!sessions_partner_id_fkey(display_name)`
              : `id, creator_id, partner_id, status, created_at, activated_at, lease_expires_at, max_expires_at, scheduled_end_at, checkin_id, termination_reason, creator_last_seen_at, partner_last_seen_at,
                 creator:users!sessions_creator_id_fkey(display_name),
                 partner:users!sessions_partner_id_fkey(display_name)`) as any
          )
          .eq('id', id)
          .single();
      let { data: session, error: findErr } = await heartbeatSelect(true);
      if (findErr && isMigrationMissingError(findErr)) {
        ({ data: session, error: findErr } = await heartbeatSelect(false));
      }

      assertLookupAnswered(findErr, 'session');
      if (findErr || !session) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }

      const isCreator = session.creator_id === userId;
      const isPartner = session.partner_id === userId;

      if (!isCreator && !isPartner && !(await isSessionParticipant(session, userId))) {
        res.status(403).json({ error: 'Not a participant of this session' });
        return;
      }

      if (session.status === 'ended') {
        res.json({
          status: 'ended',
          terminationReason: session.termination_reason || 'session_ended',
        });
        return;
      }

      const now = Date.now();
      const nowIso = new Date(now).toISOString();

      if (session.status === 'active' && (await expireSessionIfDue(session, now))) {
        res.json({
          status: 'ended',
          terminationReason: session.termination_reason || 'session_ended',
        });
        return;
      }

      // Participant last-seen is the roster truth (waiting or
      // active). The legacy sessions-row fields keep updating for
      // old clients, active-only as before, and only for the two
      // mirrored roles — a member 3-5 heartbeat must not stamp
      // someone else's legacy field.
      const legacyUpdate: Record<string, string> = {};
      if (isCreator) legacyUpdate.creator_last_seen_at = nowIso;
      else if (isPartner) legacyUpdate.partner_last_seen_at = nowIso;

      await Promise.all([
        touchParticipantLastSeen(session, userId, nowIso),
        Object.keys(legacyUpdate).length > 0
          ? supabase
              .from('sessions')
              .update(legacyUpdate)
              .eq('id', id)
              .eq('status', 'active')
              // Still that role: a leave may have moved it meanwhile.
              .eq(isCreator ? 'creator_id' : 'partner_id', userId)
          : Promise.resolve(),
      ]);

      // Presence rides the heartbeat (see git history: broadcast
      // alone left UIs on "Waiting for partner" forever). The
      // roster is the generalisation; legacy partner* fields are
      // the first other member, exactly the old 2-driver values.
      const participants = await fetchRoster(session);
      const legacy = legacyPartnerFields(participants, userId, session.status);

      res.json({
        status: session.status,
        leaseExpiresAt: session.lease_expires_at,
        maxExpiresAt: session.max_expires_at,
        scheduledEndAt: session.scheduled_end_at,
        checkinId: session.checkin_id,
        partnerId: legacy.partnerId,
        partnerName: legacy.partnerName,
        partnerConnected: legacy.partnerConnected,
        hostId: session.creator_id,
        joinsLocked: Boolean((session as any).joins_locked),
        maxParticipants: session.max_participants ?? 2,
        participants,
      });
    } catch (err) {
      console.error('[sessions/heartbeat] error:', (err as Error).message);
      res.status(failureStatus(err)).json({ error: 'Heartbeat failed' });
    }
  }
);

// ─── POST /api/sessions/:id/decision ──────────────────────────────────────────
// Handles global continuation decision. S28 (Abhay 2026-12-29):
// extend (keep_6h) and schedule-end (end_1h/end_2h) are HOST
// ONLY at every drive size, pair included — one driver owns the
// lease clock, the other asks them. creator_id is the host
// mirror (host transfer rewrites it), so it is the check.
// Exception (2026-12-30): if the host has been silent for over
// 10 minutes (no heartbeat), an online member may keep_6h so a
// dead host phone cannot kill the drive. Schedule-end stays
// host-only even then.
// end_now is end-for-all and follows the same rights as
// PATCH /end: host only in a group session, either participant
// in a legacy 2-driver session (unchanged).
router.post(
  '/:id/decision',
  requireAuth,
  sessionLimiter,
  sessionActionLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const { id } = req.params;
    const userId = req.userId!;
    const decisionBody = req.body as { action?: unknown; checkinId?: unknown } | undefined;
    const action = bodyString(decisionBody?.action, 16) as 'keep_6h' | 'end_1h' | 'end_2h' | 'end_now' | '';
    const checkinId = bodyString(decisionBody?.checkinId, 64);

    if (!action || !['keep_6h', 'end_1h', 'end_2h', 'end_now'].includes(action)) {
      res.status(400).json({ error: 'Invalid decision action' });
      return;
    }

    try {
      const { data: session, error: findErr } = await supabase
        .from('sessions')
        .select('id, creator_id, partner_id, status, created_at, activated_at, lease_expires_at, max_expires_at, scheduled_end_at, checkin_id, creator_last_seen_at, partner_last_seen_at, max_participants')
        .eq('id', id)
        .single();

      assertLookupAnswered(findErr, 'session');
      if (findErr || !session) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }

      if (!(await isSessionParticipant(session, userId))) {
        res.status(403).json({ error: 'Not a participant of this session' });
        return;
      }

      if (session.status === 'ended') {
        res.json({ status: 'ended', message: 'Session already ended' });
        return;
      }

      if (session.status !== 'active') {
        res.status(409).json({ error: 'Session has not started yet', code: 'SESSION_NOT_ACTIVE' });
        return;
      }

      const now = Date.now();

      const isHost = session.creator_id === userId;
      let standInExtend = false;
      if (action !== 'end_now' && !isHost) {
        // Stand-in extend (keep_6h only): host silent >10min and
        // the caller an online member. Presence is the roster's
        // last_seen_at (heartbeat-stamped), with the legacy
        // creator/partner columns as a floor — the heartbeat
        // always stamps those, the participant row is best-effort,
        // so a live host must never read as silent because one
        // roster write failed.
        if (action === 'keep_6h') {
          const roster = await fetchRoster(session);
          const fresher = (a: string | null, b: string | null | undefined) =>
            !a || (b && new Date(b).getTime() > new Date(a).getTime()) ? b ?? a : a;
          const presence = roster.map((entry) => ({
            ...entry,
            lastSeenAt:
              entry.userId === session.creator_id
                ? fresher(entry.lastSeenAt, session.creator_last_seen_at)
                : entry.userId === session.partner_id
                  ? fresher(entry.lastSeenAt, session.partner_last_seen_at)
                  : entry.lastSeenAt,
          }));
          const endsAtMs = Math.min(
            session.lease_expires_at
              ? new Date(session.lease_expires_at).getTime()
              : Infinity,
            session.scheduled_end_at
              ? new Date(session.scheduled_end_at).getTime()
              : Infinity,
            sessionMaxExpiryMs(session, now)
          );
          standInExtend = canStandInExtend({
            roster: presence,
            hostId: session.creator_id,
            userId,
            nowMs: now,
            endsAtMs: Number.isFinite(endsAtMs) ? endsAtMs : null,
          });
        }
        if (!standInExtend) {
          res.status(403).json({
            error: 'Only the host can extend or schedule the end of this drive.',
            code: 'NOT_HOST',
          });
          return;
        }
      }

      // Explicit "End now" ends the session for everyone, via
      // the same atomic RPC (and host rights) as PATCH /end —
      // a group member must not bypass host-only end here.
      if (action === 'end_now') {
        const { data: rpcRes, error: rpcErr } = await supabase.rpc(
          'end_session_for_all',
          { p_session_id: id, p_actor_id: userId }
        );
        if (rpcErr || !rpcRes) {
          console.error('[sessions/decision] end RPC error:', rpcErr?.message, rpcErr?.code);
          answerRpcFailure(res, rpcErr, 'Session end');
          return;
        }
        if (rpcRes.success !== true) {
          if (answerSessionRpcRefusal(res, rpcRes.code)) return;
          res.status(400).json({ error: 'Failed to end session', code: rpcRes.code || 'END_FAILED' });
          return;
        }
        res.json({
          status: 'ended',
          terminationReason: 'user_ended',
          hostId: rpcRes.hostId,
          participants: normalizeRoster(rpcRes.participants),
        });
        return;
      }

      if (await expireSessionIfDue(session, now)) {
        res.status(410).json({
          status: 'ended',
          terminationReason: (session as any).termination_reason,
          error: 'Session has already expired',
        });
        return;
      }
      const maxExpiryMs = sessionMaxExpiryMs(session, now);

      let newLeaseExpiresAt: string;
      let newScheduledEndAt: string | null = null;

      if (action === 'keep_6h') {
        // Keep for another 6 hours, subject to 24h hard maximum from activation
        const currentLeaseMs = session.lease_expires_at
          ? new Date(session.lease_expires_at).getTime()
          : now;
        const targetMs = Math.max(now, currentLeaseMs) + 6 * 60 * 60 * 1000;
        const boundedMs = Math.min(targetMs, maxExpiryMs);
        newLeaseExpiresAt = new Date(boundedMs).toISOString();
        newScheduledEndAt = null;
      } else if (action === 'end_1h') {
        // Schedule to end in 1 hour (bounded by max 24h ceiling)
        const boundedMs = Math.min(now + 60 * 60 * 1000, maxExpiryMs);
        newLeaseExpiresAt = new Date(boundedMs).toISOString();
        newScheduledEndAt = newLeaseExpiresAt;
      } else {
        // 'end_2h' - Schedule to end in 2 hours (bounded by max 24h ceiling)
        const boundedMs = Math.min(now + 2 * 60 * 60 * 1000, maxExpiryMs);
        newLeaseExpiresAt = new Date(boundedMs).toISOString();
        newScheduledEndAt = newLeaseExpiresAt;
      }

      // Concurrency guard: Only update if the session is still active (prevents revival if ended concurrently)
      let updateQuery = supabase
        .from('sessions')
        .update({
          lease_expires_at: newLeaseExpiresAt,
          scheduled_end_at: newScheduledEndAt,
          checkin_id: checkinId || `checkin-${Date.now()}`,
        })
        .eq('id', id)
        .eq('status', 'active');
      if (standInExtend && session.lease_expires_at) {
        // Two stand-ins tapping together: only the first moves
        // the lease; the second lands in the re-read below and
        // is answered with the already-extended lease.
        updateQuery = updateQuery.eq('lease_expires_at', session.lease_expires_at);
      }
      const { data: updated, error: updateErr } = await updateQuery
        // Host may have transferred between the read and here;
        // the lease only moves under the host we authorised
        // against (the caller themselves, or the silent host a
        // stand-in is extending for).
        .eq('creator_id', session.creator_id)
        .select('id, status, lease_expires_at, max_expires_at, scheduled_end_at, checkin_id')
        .maybeSingle();

      if (updateErr) {
        console.error('[sessions/decision] update error:', updateErr);
        res.status(500).json({ error: 'Failed to record session decision' });
        return;
      }

      if (!updated) {
        // No row updated: ended concurrently, or host transferred
        // away from the caller mid-request. Re-read to answer
        // honestly instead of claiming the drive ended.
        const { data: current } = await supabase
          .from('sessions')
          .select('status, creator_id, lease_expires_at, max_expires_at, scheduled_end_at, checkin_id')
          .eq('id', id)
          .maybeSingle();
        // Another driver extended first (two stand-ins racing, or
        // the host came back): the goal is met, answer with the
        // live lease instead of stacking a second 6 hours.
        if (
          current &&
          current.status === 'active' &&
          current.lease_expires_at &&
          current.lease_expires_at !== session.lease_expires_at
        ) {
          res.json({
            status: current.status,
            leaseExpiresAt: current.lease_expires_at,
            maxExpiresAt: current.max_expires_at,
            scheduledEndAt: current.scheduled_end_at,
            checkinId: current.checkin_id,
          });
          return;
        }
        if (current && current.status === 'active' && current.creator_id !== session.creator_id) {
          res.status(403).json({
            error: 'Only the host can extend or schedule the end of this drive.',
            code: 'NOT_HOST',
          });
          return;
        }
        res.json({ status: 'ended', message: 'Session is no longer active' });
        return;
      }

      res.json({
        status: updated.status,
        leaseExpiresAt: updated.lease_expires_at,
        maxExpiresAt: updated.max_expires_at,
        scheduledEndAt: updated.scheduled_end_at,
        checkinId: updated.checkin_id,
      });
    } catch (err) {
      console.error('[sessions/decision] error:', (err as Error).message);
      res.status(failureStatus(err)).json({ error: 'Failed to process decision' });
    }
  }
);

// ─── PATCH /api/sessions/:id/end ─────────────────────────────────────────────
// End the drive for EVERYONE. Group (>2): host only — members
// get 403 NOT_HOST and should POST /leave instead. Legacy
// 2-driver: either participant may end (old apps have no leave
// action). Atomic via end_session_for_all (deletes all location
// rows). Legacy { message } field preserved for old clients.
router.patch(
  '/:id/end',
  requireAuth,
  sessionLimiter,
  sessionSafetyLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const { id } = req.params;
    const userId = req.userId!;

    try {
      const { data: rpcRes, error: rpcErr } = await supabase.rpc(
        'end_session_for_all',
        { p_session_id: id, p_actor_id: userId }
      );
      if (rpcErr || !rpcRes) {
        console.error('[sessions/end] RPC error:', rpcErr?.message, rpcErr?.code);
        answerRpcFailure(res, rpcErr, 'Session end');
        return;
      }
      if (rpcRes.success !== true) {
        if (answerSessionRpcRefusal(res, rpcRes.code)) return;
        res.status(400).json({ error: 'Failed to end session', code: rpcRes.code || 'END_FAILED' });
        return;
      }
      res.json({
        message: rpcRes.alreadyEnded ? 'Session already ended' : 'Session ended',
        success: true,
        sessionId: rpcRes.sessionId,
        status: 'ended',
        ended: true,
        alreadyEnded: Boolean(rpcRes.alreadyEnded),
        hostId: rpcRes.hostId,
        joinsLocked: Boolean(rpcRes.joinsLocked),
        maxParticipants: rpcRes.maxParticipants,
        // The drive is over for the caller too: no roster to hand out.
        participants: rpcRes.alreadyEnded ? [] : normalizeRoster(rpcRes.participants),
      });
    } catch (err) {
      console.error('[sessions/end] error:', (err as Error).message);
      res.status(failureStatus(err)).json({ error: 'Failed to end session' });
    }
  }
);

// ─── POST /api/sessions/:id/leave ────────────────────────────────────────────
// Leave the drive; everyone else continues. Deletes the caller's
// participant + location rows atomically (leave_session RPC).
// Host leaving transfers host to the longest-present remaining
// member; last member leaving ends the session. The response
// carries the remaining roster + host ids so the client can
// broadcast participant_left with authoritative state (broadcasts
// are client-side). A retry after a successful leave answers
// 403 NOT_PARTICIPANT — clients treat that as already-left.
router.post(
  '/:id/leave',
  requireAuth,
  sessionLimiter,
  sessionSafetyLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const { id } = req.params;
    const userId = req.userId!;

    try {
      const { data: rpcRes, error: rpcErr } = await supabase.rpc('leave_session', {
        p_session_id: id,
        p_user_id: userId,
      });
      if (rpcErr || !rpcRes) {
        console.error('[sessions/leave] RPC error:', rpcErr?.message, rpcErr?.code);
        answerRpcFailure(res, rpcErr, 'Session leave');
        return;
      }
      if (rpcRes.success !== true) {
        if (answerSessionRpcRefusal(res, rpcRes.code)) return;
        res.status(400).json({ error: 'Failed to leave session', code: rpcRes.code || 'LEAVE_FAILED' });
        return;
      }
      // Payer-leaves grace: if the leaver was the group's Pro
      // payer, remaining members keep Pro to session end.
      if (rpcRes.left && !rpcRes.ended) {
        const { data: leavingSession } = await supabase
          .from('sessions')
          .select('max_expires_at')
          .eq('id', id)
          .maybeSingle();
        await recordProGraceOnLeave({
          sessionId: id as string,
          leaverUserId: userId,
          sessionMaxExpiresAtMs: leavingSession?.max_expires_at
            ? new Date(leavingSession.max_expires_at).getTime()
            : null,
        });
      }
      console.log(
        `[sessions/leave] User ${userId} left session ${id}` +
          (rpcRes.hostTransferred ? ` (host -> ${rpcRes.newHostId})` : '') +
          (rpcRes.ended ? ' (session ended)' : '')
      );
      res.json({
        success: true,
        sessionId: rpcRes.sessionId,
        status: rpcRes.status,
        left: Boolean(rpcRes.left),
        alreadyEnded: Boolean(rpcRes.alreadyEnded),
        ended: Boolean(rpcRes.ended),
        wasHost: Boolean(rpcRes.wasHost),
        hostTransferred: Boolean(rpcRes.hostTransferred),
        previousHostId: rpcRes.previousHostId ?? null,
        newHostId: rpcRes.newHostId ?? null,
        hostId: rpcRes.hostId,
        leftUserId: rpcRes.leftUserId,
        joinsLocked: Boolean(rpcRes.joinsLocked),
        maxParticipants: rpcRes.maxParticipants,
        // The drive is over for the caller too: no roster to hand out.
        participants: rpcRes.alreadyEnded ? [] : normalizeRoster(rpcRes.participants),
      });
    } catch (err) {
      console.error('[sessions/leave] error:', (err as Error).message);
      res.status(failureStatus(err)).json({ error: 'Failed to leave session' });
    }
  }
);

// ─── POST /api/sessions/:id/join-lock ────────────────────────────────────────
// Host only. Body { locked: boolean }. While locked, new code
// joins are refused JOINS_LOCKED; existing members still rejoin.
// Response carries roster + joinsLocked for the client broadcast.
router.post(
  '/:id/join-lock',
  requireAuth,
  sessionLimiter,
  sessionSafetyLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const { id } = req.params;
    const userId = req.userId!;
    const parsed = parseJoinLockBody(req.body);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error, code: 'VALIDATION_ERROR' });
      return;
    }

    try {
      const { data: rpcRes, error: rpcErr } = await supabase.rpc('set_joins_locked', {
        p_session_id: id,
        p_actor_id: userId,
        p_locked: parsed.locked,
      });
      if (rpcErr || !rpcRes) {
        console.error('[sessions/join-lock] RPC error:', rpcErr?.message, rpcErr?.code);
        answerRpcFailure(res, rpcErr, 'Join lock');
        return;
      }
      if (rpcRes.success !== true) {
        if (answerSessionRpcRefusal(res, rpcRes.code)) return;
        res.status(400).json({ error: 'Failed to update join lock', code: rpcRes.code || 'LOCK_FAILED' });
        return;
      }
      res.json({
        success: true,
        sessionId: rpcRes.sessionId,
        status: rpcRes.status,
        hostId: rpcRes.hostId,
        joinsLocked: Boolean(rpcRes.joinsLocked),
        maxParticipants: rpcRes.maxParticipants,
        participants: normalizeRoster(rpcRes.participants),
      });
    } catch (err) {
      console.error('[sessions/join-lock] error:', (err as Error).message);
      res.status(failureStatus(err)).json({ error: 'Failed to update join lock' });
    }
  }
);

// ─── POST /api/sessions/:id/code/rotate ──────────────────────────────────────
// Host only. Mints a fresh join code; the old code stops working
// immediately. Lock state is unchanged (rotate while locked stays
// locked until the host unlocks). Candidate codes are generated
// here (CSPRNG) and claimed atomically by rotate_session_code,
// retrying on CODE_TAKEN.
router.post(
  '/:id/code/rotate',
  requireAuth,
  sessionLimiter,
  sessionSafetyLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const { id } = req.params;
    const userId = req.userId!;

    try {
      for (let attempt = 0; attempt < 10; attempt++) {
        const candidate = generateCode();
        const { data: rpcRes, error: rpcErr } = await supabase.rpc(
          'rotate_session_code',
          { p_session_id: id, p_actor_id: userId, p_new_code: candidate }
        );
        // Held by an ended drive's row: just as taken.
        if (rpcErr?.code === UNIQUE_VIOLATION) continue;
        if (rpcErr || !rpcRes) {
          console.error('[sessions/code-rotate] RPC error:', rpcErr?.message, rpcErr?.code);
          answerRpcFailure(res, rpcErr, 'Code rotation');
          return;
        }
        if (rpcRes.success === true) {
          console.log(
            `[sessions/code-rotate] Session ${id} code rotated (code ${candidate.slice(0, 2)}••) by host ${userId}`
          );
          res.json({
            success: true,
            sessionId: rpcRes.sessionId,
            status: rpcRes.status,
            hostId: rpcRes.hostId,
            code: rpcRes.code,
            joinsLocked: Boolean(rpcRes.joinsLocked),
            maxParticipants: rpcRes.maxParticipants,
            participants: normalizeRoster(rpcRes.participants),
          });
          return;
        }
        if (rpcRes.code === 'CODE_TAKEN') continue;
        if (answerSessionRpcRefusal(res, rpcRes.code)) return;
        res.status(400).json({ error: 'Failed to rotate code', code: rpcRes.code || 'ROTATE_FAILED' });
        return;
      }
      res.status(500).json({ error: 'Failed to rotate code', code: 'CODE_GENERATION_FAILED' });
    } catch (err) {
      console.error('[sessions/code-rotate] error:', (err as Error).message);
      res.status(failureStatus(err)).json({ error: 'Failed to rotate code' });
    }
  }
);

// ─── Helper: Verify Session Membership ──────────────────────────────────────
async function getActiveSessionParticipant(
  sessionId: string,
  userId: string
): Promise<{ isParticipant: boolean; session?: any }> {
  const selectParticipantSession = async (withGroupCols: boolean): Promise<any> =>
    supabase
      .from('sessions')
      .select(
        (withGroupCols
          ? `id, creator_id, partner_id, max_participants, status, created_at, activated_at,
             creator_last_seen_at, partner_last_seen_at, destination_version, destination_name,
             creator:users!sessions_creator_id_fkey(display_name),
             partner:users!sessions_partner_id_fkey(display_name)`
          : `id, creator_id, partner_id, status, created_at, activated_at,
             creator_last_seen_at, partner_last_seen_at, destination_version, destination_name,
             creator:users!sessions_creator_id_fkey(display_name),
             partner:users!sessions_partner_id_fkey(display_name)`) as any
      )
      .eq('id', sessionId)
      .maybeSingle();

  let { data: session, error } = await selectParticipantSession(true);
  if (error && isMigrationMissingError(error)) {
    ({ data: session, error } = await selectParticipantSession(false));
  }

  assertLookupAnswered(error, 'session');
  if (error || !session) return { isParticipant: false };
  const isParticipant = await isSessionParticipant(session, userId);
  return { isParticipant, session };
}

/** Display name for any roster member (legacy embeds first). */
async function displayNameForMember(session: any, memberId: string): Promise<string> {
  if (session.creator_id === memberId) {
    return embeddedDisplayName(session.creator) ?? 'Driver';
  }
  if (session.partner_id === memberId) {
    return embeddedDisplayName(session.partner) ?? 'Driver';
  }
  const roster = await fetchRoster(session);
  return roster.find((p) => p.userId === memberId)?.displayName ?? 'Driver';
}

// ─── GET /api/sessions/:id/time ──────────────────────────────────────────────
// Authoritative server timestamp for client clock synchronization (NTP-style)
// NTP four-timestamp form: serverReceivedAt is stamped BEFORE auth
// and the membership query, serverTimestamp right before the reply,
// so the client removes server processing from the RTT instead of
// counting it as network delay (syncTiming.clockSampleFromExchange).
router.get(
  '/:id/time',
  (_req: Request, res: Response, next) => {
    res.locals.receivedAt = Date.now();
    next();
  },
  requireAuth,
  sessionLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const id = req.params.id as string;
    const userId = req.userId!;

    try {
      // Membership only: no user-name joins on the clock path.
      const { data: session, error } = await supabase
        .from('sessions')
        .select('id, creator_id, partner_id')
        .eq('id', id)
        .maybeSingle();
      assertLookupAnswered(error, 'session');
      if (!session || !(await isSessionParticipant(session, userId))) {
        res.status(403).json({ error: 'Not a participant of this session' });
        return;
      }

      const now = Date.now();
      res.json({
        serverReceivedAt: res.locals.receivedAt as number,
        serverTimestamp: now,
        serverIso: new Date(now).toISOString(),
      });
    } catch (err) {
      console.error('[sessions/time] error:', (err as Error).message);
      res.status(failureStatus(err)).json({ error: 'Failed to retrieve server time' });
    }
  }
);

// ─── Music Synchronization & Route Proposal DTOs ──────────────────────────────

export interface SongMetadata {
  // Track identity (lib/musicMetadata): the client's
  // sanitizePartnerSong needs these to rebuild the track on reconnect.
  id?: string;
  source?: 'audius' | 'youtube' | 'spotify';
  thumbnail?: string;
  duration?: number;
  uri?: string;
  youtubeVideoId?: string;
  title: string;
  artist: string;
  artworkUrl?: string | null;
  durationMs?: number;
  streamUrl?: string | null;
}

export interface MusicStateSnapshot {
  sessionId: string;
  eventId: string;
  revision: number;
  songId: string;
  songMetadata: SongMetadata;
  playbackAuthorityUserId: string;
  lastRequestedByUserId: string;
  positionMs: number;
  isPlaying: boolean;
  startAtServerMs: number | null;
  serverTimestamp: number;
  updatedAt: string;
}

export interface MusicStateResponse {
  active: boolean;
  state: MusicStateSnapshot | null;
}

export interface RouteProposalSummary {
  summary: string;
  distanceMeters: number;
  durationSeconds: number;
  deltaDistanceMeters: number;
  deltaDurationSeconds: number;
  routeId?: string;
  routeTitle?: string;
  corridorRoads?: string[];
}

export interface RouteProposal {
  id: string;
  proposalId: string;
  sessionId: string;
  createdBy: string;
  proposerUserId: string;
  proposerName: string;
  destinationVersion: number;
  destinationName: string;
  alternativeRouteSummary: string;
  routeId?: string;
  routeTitle?: string;
  corridorRoads?: string[];
  routeSummary: RouteProposalSummary;
  deltaDistanceMeters: number;
  deltaDurationSeconds: number;
  status: 'pending' | 'accepted' | 'rejected' | 'expired';
  /** Local-decide tally (counts only, never who voted how). */
  tally?: ProposalVoteTally;
  respondedBy?: string | null;
  respondedAt?: string | null;
  expiresAt: string;
  createdAt: string;
}

export interface RouteProposalResponse {
  success: boolean;
  proposal: RouteProposal | null;
}

// ─── Serialization & Mapping Helpers ──────────────────────────────────────────

/**
 * Partner-supplied media URLs are forwarded to the other participant's
 * phone, which loads them in its image component / media player. Only
 * allow public https URLs: no http (tracking pixels), no localhost or
 * private/loopback IP literals (the partner's phone must never be made
 * to fetch addresses on its own LAN — client-side SSRF).
 */
export function safeMediaUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  // URL.hostname keeps IPv6 brackets in some runtimes and strips
  // them in others; normalise before range checks so the IPv6
  // guards below can never be dead code (audit F5).
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.local')) return null;
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (
      a === 10 || a === 127 || a === 0 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127) // CGNAT 100.64.0.0/10
    ) {
      return null;
    }
  }
  if (host.includes(':')) {
    // IPv6 literal: block loopback, unspecified, link-local
    // (fe80::/10), unique-local (fc00::/7), and IPv4-mapped forms
    // (the mapped IPv4 tail is range-checked by the rules above
    // only when written dotted — hex-tail mapped forms are blocked
    // outright; no legitimate media CDN uses them).
    const h = host;
    if (
      h === '::1' || h === '::' ||
      /^fe[89ab]/.test(h) ||
      /^f[cd]/.test(h) ||
      h.startsWith('::ffff:')
    ) {
      return null;
    }
  }
  // Return the normalised URL, not the raw input: parser quirks
  // (credentials, fragments, odd encodings) must not ride through.
  if (url.username || url.password) return null;
  return url.href;
}

export function mapDbRowToMusicSnapshot(row: any): MusicStateSnapshot {
  const metadata = typeof row.song_metadata === 'object' && row.song_metadata !== null
    ? row.song_metadata
    : {};

  return {
    sessionId: row.session_id,
    eventId: row.event_id,
    revision: Number(row.revision ?? row.event_seq ?? 1),
    songId: row.song_id,
    songMetadata: {
      ...snapshotIdentity(metadata, row.song_id, safeMediaUrl),
      title: metadata.title || 'Unknown Track',
      artist: metadata.artist || 'Unknown Artist',
      artworkUrl: safeMediaUrl(metadata.artworkUrl || metadata.thumbnail),
      durationMs: Number(metadata.durationMs ?? (metadata.duration ? metadata.duration * 1000 : 0)),
      streamUrl: safeMediaUrl(metadata.streamUrl || metadata.audioUrl),
    },
    playbackAuthorityUserId: row.playback_authority_user_id,
    lastRequestedByUserId: row.last_requested_by_user_id || row.requesting_user_id || row.playback_authority_user_id,
    positionMs: Number(row.position_ms ?? 0),
    isPlaying: Boolean(row.is_playing),
    startAtServerMs: row.start_at_server_ms !== null && row.start_at_server_ms !== undefined ? Number(row.start_at_server_ms) : null,
    serverTimestamp: row.server_timestamp ? new Date(row.server_timestamp).getTime() : Date.now(),
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : new Date().toISOString(),
  };
}

export function normalizeMusicSnapshot(cached: any): MusicStateSnapshot {
  const metadata = typeof cached.songMetadata === 'object' && cached.songMetadata !== null
    ? cached.songMetadata
    : {};

  return {
    sessionId: cached.sessionId,
    eventId: cached.eventId,
    revision: Number(cached.revision ?? cached.eventSeq ?? 1),
    songId: cached.songId,
    songMetadata: {
      ...snapshotIdentity(metadata, cached.songId, safeMediaUrl),
      title: metadata.title || 'Unknown Track',
      artist: metadata.artist || 'Unknown Artist',
      artworkUrl: safeMediaUrl(metadata.artworkUrl || metadata.thumbnail),
      durationMs: Number(metadata.durationMs ?? (metadata.duration ? metadata.duration * 1000 : 0)),
      streamUrl: safeMediaUrl(metadata.streamUrl || metadata.audioUrl),
    },
    playbackAuthorityUserId: cached.playbackAuthorityUserId,
    lastRequestedByUserId: cached.lastRequestedByUserId || cached.requestingUserId || cached.playbackAuthorityUserId,
    positionMs: Number(cached.positionMs ?? 0),
    isPlaying: Boolean(cached.isPlaying),
    startAtServerMs: cached.startAtServerMs !== null && cached.startAtServerMs !== undefined ? Number(cached.startAtServerMs) : null,
    serverTimestamp: typeof cached.serverTimestamp === 'number' ? cached.serverTimestamp : Date.now(),
    updatedAt: cached.updatedAt ? new Date(cached.updatedAt).toISOString() : new Date().toISOString(),
  };
}

export function mapDbRowToRouteProposal(row: any, fallbackProposerName = 'Driver'): RouteProposal {
  const summary = typeof row.route_summary === 'object' && row.route_summary !== null
    ? row.route_summary
    : {};
  const summaryText = summary.summary || 'Alternative Route';
  const distMeters = Number(summary.distanceMeters ?? 0);
  const durSeconds = Number(summary.durationSeconds ?? 0);
  const deltaDist = Number(summary.deltaDistanceMeters ?? 0);
  const deltaDur = Number(summary.deltaDurationSeconds ?? 0);

  return {
    id: row.id,
    proposalId: row.id,
    sessionId: row.session_id,
    createdBy: row.created_by,
    proposerUserId: row.created_by,
    proposerName: fallbackProposerName,
    destinationVersion: Number(row.destination_version ?? 0),
    destinationName: row.destination_name,
    alternativeRouteSummary: summaryText,
    routeId: typeof summary.routeId === 'string' ? summary.routeId : undefined,
    routeTitle: typeof summary.routeTitle === 'string' ? summary.routeTitle : undefined,
    corridorRoads: Array.isArray(summary.corridorRoads)
      ? summary.corridorRoads.filter((r: unknown) => typeof r === 'string').slice(0, 6)
      : undefined,
    routeSummary: {
      summary: summaryText,
      distanceMeters: distMeters,
      durationSeconds: durSeconds,
      deltaDistanceMeters: deltaDist,
      deltaDurationSeconds: deltaDur,
      routeId: typeof summary.routeId === 'string' ? summary.routeId : undefined,
      routeTitle: typeof summary.routeTitle === 'string' ? summary.routeTitle : undefined,
      corridorRoads: Array.isArray(summary.corridorRoads)
        ? summary.corridorRoads.filter((r: unknown) => typeof r === 'string').slice(0, 6)
        : undefined,
    },
    deltaDistanceMeters: deltaDist,
    deltaDurationSeconds: deltaDur,
    status: row.status,
    respondedBy: row.responded_by ?? null,
    respondedAt: row.responded_at ? new Date(row.responded_at).toISOString() : null,
    expiresAt: new Date(row.expires_at).toISOString(),
    createdAt: new Date(row.created_at).toISOString(),
  };
}

export function normalizeRouteProposal(cached: any): RouteProposal {
  const summary = typeof cached.routeSummary === 'object' && cached.routeSummary !== null
    ? cached.routeSummary
    : {};
  const summaryText = cached.alternativeRouteSummary || summary.summary || 'Alternative Route';
  const deltaDist = Number(cached.deltaDistanceMeters ?? summary.deltaDistanceMeters ?? 0);
  const deltaDur = Number(cached.deltaDurationSeconds ?? summary.deltaDurationSeconds ?? 0);

  return {
    id: cached.id || cached.proposalId,
    proposalId: cached.proposalId || cached.id,
    sessionId: cached.sessionId,
    createdBy: cached.createdBy || cached.proposerUserId,
    proposerUserId: cached.proposerUserId || cached.createdBy,
    proposerName: cached.proposerName || 'Driver',
    destinationVersion: Number(cached.destinationVersion ?? 0),
    destinationName: cached.destinationName,
    alternativeRouteSummary: summaryText,
    routeId: cached.routeId || summary.routeId || undefined,
    routeTitle: cached.routeTitle || summary.routeTitle || undefined,
    corridorRoads: Array.isArray(cached.corridorRoads)
      ? cached.corridorRoads.filter((r: unknown) => typeof r === 'string').slice(0, 6)
      : Array.isArray(summary.corridorRoads)
        ? summary.corridorRoads.filter((r: unknown) => typeof r === 'string').slice(0, 6)
        : undefined,
    routeSummary: {
      summary: summaryText,
      distanceMeters: Number(summary.distanceMeters ?? 0),
      durationSeconds: Number(summary.durationSeconds ?? 0),
      deltaDistanceMeters: deltaDist,
      deltaDurationSeconds: deltaDur,
      routeId: cached.routeId || summary.routeId || undefined,
      routeTitle: cached.routeTitle || summary.routeTitle || undefined,
      corridorRoads: Array.isArray(cached.corridorRoads)
        ? cached.corridorRoads.filter((r: unknown) => typeof r === 'string').slice(0, 6)
        : Array.isArray(summary.corridorRoads)
          ? summary.corridorRoads.filter((r: unknown) => typeof r === 'string').slice(0, 6)
          : undefined,
    },
    deltaDistanceMeters: deltaDist,
    deltaDurationSeconds: deltaDur,
    status: cached.status || 'pending',
    tally: cached.tally ? normalizeVoteTally(cached.tally) : undefined,
    respondedBy: cached.respondedBy ?? null,
    respondedAt: cached.respondedAt ? new Date(cached.respondedAt).toISOString() : null,
    expiresAt: new Date(cached.expiresAt).toISOString(),
    createdAt: new Date(cached.createdAt).toISOString(),
  };
}

// ─── Route Proposal Allowlist & Privacy Validator ───────────────────────────
const ALLOWED_PROPOSAL_KEYS = new Set([
  'proposalId',
  'destinationName',
  'alternativeRouteSummary',
  'routeId',
  'routeTitle',
  'corridorRoads',
  'distanceMeters',
  'durationSeconds',
  'deltaDistanceMeters',
  'deltaDurationSeconds',
  'destinationVersion',
]);

const BANNED_COORDINATE_KEYWORDS = new Set([
  'lat',
  'lng',
  'latitude',
  'longitude',
  'coords',
  'coordinates',
  'polyline',
  'points',
  'geometry',
  'path',
  'waypoints',
  'positions',
  'osrm',
  'legs',
  'steps',
]);

export function validateRouteProposalBody(body: unknown): {
  isValid: boolean;
  error?: string;
  isPrivacyViolation?: boolean;
  data?: {
    proposalId?: string;
    destinationName: string;
    alternativeRouteSummary: string;
    routeId?: string;
    routeTitle?: string;
    corridorRoads?: string[];
    distanceMeters: number;
    durationSeconds: number;
    deltaDistanceMeters: number;
    deltaDurationSeconds: number;
    destinationVersion?: number;
  };
} {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { isValid: false, error: 'Request body must be a JSON object' };
  }

  const raw = body as Record<string, unknown>;

  // Strict check: reject ANY extra keys not present in ALLOWED_PROPOSAL_KEYS
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_PROPOSAL_KEYS.has(key)) {
      const isCoord = BANNED_COORDINATE_KEYWORDS.has(key.toLowerCase());
      return {
        isValid: false,
        isPrivacyViolation: isCoord,
        error: isCoord
          ? `Privacy violation: coordinate/geometry field '${key}' is strictly prohibited`
          : `Unrecognized field '${key}' rejected by route proposal allowlist`,
      };
    }
  }

  // Scan string values for embedded coordinate keywords or structured geometry JSON
  for (const [key, val] of Object.entries(raw)) {
    if (key === 'corridorRoads') continue; // validated as string[] below
    if (typeof val === 'object' && val !== null) {
      return {
        isValid: false,
        isPrivacyViolation: true,
        error: `Privacy violation: nested object in '${key}' is strictly prohibited`,
      };
    }
    if (typeof val === 'string') {
      const lower = val.toLowerCase();
      for (const banned of BANNED_COORDINATE_KEYWORDS) {
        if (lower.includes(`"${banned}"`) || lower.includes(`${banned}:`)) {
          return {
            isValid: false,
            isPrivacyViolation: true,
            error: `Privacy violation: embedded coordinate payload detected in '${key}'`,
          };
        }
      }
    }
  }

  // Validate destinationName
  if (typeof raw.destinationName !== 'string' || raw.destinationName.trim().length === 0) {
    return { isValid: false, error: 'destinationName is required and must be a non-empty string' };
  }
  // Same limit as POST /destination: any destination can be suggested for.
  if (raw.destinationName.trim().length > 200) {
    return { isValid: false, error: 'destinationName must be 200 characters or less' };
  }

  // Validate alternativeRouteSummary
  if (typeof raw.alternativeRouteSummary !== 'string' || raw.alternativeRouteSummary.trim().length === 0) {
    return { isValid: false, error: 'alternativeRouteSummary is required and must be a non-empty string' };
  }
  if (raw.alternativeRouteSummary.trim().length > 100) {
    return { isValid: false, error: 'alternativeRouteSummary must be 100 characters or less' };
  }

  // Validate route identity (optional, but must be short strings when sent).
  // These let the partner's device match the proposed route to one of its
  // own alternatives when they accept — without them the accept was a no-op.
  let routeId: string | undefined = undefined;
  if (raw.routeId !== undefined) {
    if (typeof raw.routeId !== 'string' || raw.routeId.trim().length > 100) {
      return { isValid: false, error: 'routeId must be a string of 100 characters or less' };
    }
    routeId = raw.routeId.trim();
  }
  let routeTitle: string | undefined = undefined;
  if (raw.routeTitle !== undefined) {
    if (typeof raw.routeTitle !== 'string' || raw.routeTitle.trim().length > 100) {
      return { isValid: false, error: 'routeTitle must be a string of 100 characters or less' };
    }
    routeTitle = raw.routeTitle.trim();
  }

  // Client-minted proposal id: the partner was broadcast THIS id and
  // will decide against it, so the persisted record must use it.
  // Strict shape only (prop-<uuid-ish>); anything else is rejected
  // rather than silently re-minted into a second, undecidable id.
  let proposalId: string | undefined = undefined;
  if (raw.proposalId !== undefined) {
    if (
      typeof raw.proposalId !== 'string' ||
      !/^prop-[A-Za-z0-9-]{8,64}$/.test(raw.proposalId.trim())
    ) {
      return { isValid: false, error: 'proposalId must match prop-<id> (8-64 chars)' };
    }
    proposalId = raw.proposalId.trim();
  }

  // Corridor identity: major road NAMES only (no coordinates).
  // Bounded count/length; coordinate-keyword scan applies per name.
  let corridorRoads: string[] | undefined = undefined;
  if (raw.corridorRoads !== undefined) {
    if (
      !Array.isArray(raw.corridorRoads) ||
      raw.corridorRoads.length > 6 ||
      raw.corridorRoads.some(
        (r) => typeof r !== 'string' || r.trim().length === 0 || r.trim().length > 100
      )
    ) {
      return {
        isValid: false,
        error: 'corridorRoads must be an array of at most 6 road names (<=100 chars each)',
      };
    }
    for (const road of raw.corridorRoads as string[]) {
      const lower = road.toLowerCase();
      for (const banned of BANNED_COORDINATE_KEYWORDS) {
        if (lower.includes(`"${banned}"`) || lower.includes(`${banned}:`)) {
          return {
            isValid: false,
            isPrivacyViolation: true,
            error: `Privacy violation: embedded coordinate payload detected in 'corridorRoads'`,
          };
        }
      }
    }
    corridorRoads = (raw.corridorRoads as string[]).map((r) => r.trim());
  }

  // Validate absolute route figures
  const distanceMeters = raw.distanceMeters !== undefined ? Number(raw.distanceMeters) : 0;
  if (!Number.isFinite(distanceMeters) || distanceMeters < 0) {
    return { isValid: false, error: 'distanceMeters must be a valid non-negative number' };
  }
  const durationSeconds = raw.durationSeconds !== undefined ? Number(raw.durationSeconds) : 0;
  if (!Number.isFinite(durationSeconds) || durationSeconds < 0) {
    return { isValid: false, error: 'durationSeconds must be a valid non-negative number' };
  }

  // Validate numeric deltas
  const deltaDistanceMeters = raw.deltaDistanceMeters !== undefined ? Number(raw.deltaDistanceMeters) : 0;
  if (!Number.isFinite(deltaDistanceMeters)) {
    return { isValid: false, error: 'deltaDistanceMeters must be a valid finite number' };
  }

  const deltaDurationSeconds = raw.deltaDurationSeconds !== undefined ? Number(raw.deltaDurationSeconds) : 0;
  if (!Number.isFinite(deltaDurationSeconds)) {
    return { isValid: false, error: 'deltaDurationSeconds must be a valid finite number' };
  }

  let destinationVersion: number | undefined = undefined;
  if (raw.destinationVersion !== undefined) {
    destinationVersion = Number(raw.destinationVersion);
    if (!Number.isFinite(destinationVersion)) {
      return { isValid: false, error: 'destinationVersion must be a valid finite number' };
    }
  }

  return {
    isValid: true,
    data: {
      proposalId,
      destinationName: raw.destinationName.trim(),
      alternativeRouteSummary: raw.alternativeRouteSummary.trim(),
      routeId,
      routeTitle,
      corridorRoads,
      distanceMeters: Math.round(distanceMeters),
      durationSeconds: Math.round(durationSeconds),
      deltaDistanceMeters: Math.round(deltaDistanceMeters),
      deltaDurationSeconds: Math.round(deltaDurationSeconds),
      destinationVersion,
    },
  };
}

// ─── POST /api/sessions/:id/music-state ──────────────────────────────────────
// Persists authoritative playback state snapshot with atomic revision enforcement.
// Playback authority is the selector/lease holder (the client's
// tick authority), validated as a participant — NOT forced to the
// creator. Forcing the creator split the snapshot from the live
// tick protocol: a partner-selected track reconnected with the
// creator as authority and real ticks were rejected.
router.post(
  '/:id/music-state',
  requireAuth,
  sessionLimiter,
  sessionActionLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const id = req.params.id as string;
    const userId = req.userId!;
    // Every field is partner-controlled input: scalars are type- and
    // range-checked, and songMetadata is shaped into a bounded
    // allowlist before it is persisted (was stored verbatim, up to
    // the 1MB body limit, in two tables).
    const parsed = parseMusicStateBody(req.body);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error, code: 'VALIDATION_ERROR' });
      return;
    }
    const songMetadata = sanitizeSongMetadata(
      (req.body as { songMetadata?: unknown } | undefined)?.songMetadata,
      safeMediaUrl
    );

    try {
      const { isParticipant, session } = await getActiveSessionParticipant(id, userId);
      if (!isParticipant || !session || session.status === 'ended') {
        res.status(403).json({ error: 'Session is not active or unauthorized' });
        return;
      }

      const expectedRevision = parsed.expectedRevision;

      const claimedAuthority = (
        req.body as { playbackAuthorityUserId?: unknown } | undefined
      )?.playbackAuthorityUserId;
      const claimedIsParticipant =
        typeof claimedAuthority === 'string' &&
        UUID_REGEX.test(claimedAuthority) &&
        (await isSessionParticipant(session, claimedAuthority));
      const playbackAuthorityUserId = resolveMusicAuthority({
        claimed: claimedAuthority,
        actorId: userId,
        isParticipant: () => claimedIsParticipant,
      });
      const lastRequestedByUserId = userId; // Requesting actor (authenticated)
      const positionMs = parsed.positionMs;
      const isPlaying = parsed.isPlaying;
      const startAtServerMs = parsed.startAtServerMs;

      // 1. Authoritative persistence via PostgreSQL stored procedure (handles session lock & revision check)
      try {
        const { data: rpcRes, error: rpcErr } = await supabase.rpc('save_music_state', {
          p_session_id: id,
          p_actor_id: userId,
          p_expected_revision: expectedRevision,
          p_event_id: parsed.eventId,
          p_song_id: parsed.songId,
          p_song_metadata: songMetadata,
          p_playback_authority_user_id: playbackAuthorityUserId,
          p_last_requested_by_user_id: lastRequestedByUserId,
          p_position_ms: positionMs,
          p_is_playing: isPlaying,
          p_start_at_server_ms: startAtServerMs,
        });

        if (rpcErr) {
          console.error('[sessions/music-state] RPC error:', rpcErr.message);
          res.status(500).json({
            error: 'Authoritative music state persistence failed',
            code: 'PERSISTENCE_FAILED',
          });
          return;
        }

        if (rpcRes) {
          if (rpcRes.success === false && rpcRes.code === 'IDEMPOTENCY_KEY_REUSE') {
            res.status(409).json({
              error: 'Event ID reused with conflicting payload',
              code: 'IDEMPOTENCY_KEY_REUSE',
            });
            return;
          }

          if (rpcRes.success === false && rpcRes.code === 'REVISION_CONFLICT') {
            res.status(409).json({
              error: 'Stale music event revision',
              code: 'REVISION_CONFLICT',
              currentRevision: rpcRes.currentRevision,
              expectedRevision: rpcRes.expectedRevision,
            });
            return;
          }

          if (rpcRes.success === true && rpcRes.state) {
            const canonicalState: MusicStateSnapshot = normalizeMusicSnapshot(rpcRes.state);
            // Non-blocking auxiliary cache write in Redis with atomic CAS
            redisService.setMusicStateIfNewer(`session:${id}:music_state`, canonicalState, 86400).catch((cacheErr) => {
              console.warn('[sessions/music-state] Redis cache write non-fatal warning:', (cacheErr as Error).message);
            });

            res.json({
              success: true,
              active: true,
              idempotent: Boolean(rpcRes.idempotent),
              serverTimestamp: canonicalState.serverTimestamp,
              revision: canonicalState.revision,
              state: canonicalState,
            });
            return;
          }

          // Log the RPC's raw error server-side; clients get a generic
          // message (raw Postgres/RPC text leaks internal function and
          // schema detail to any participant who triggers it).
          if (rpcRes.error) {
            console.error('[sessions/music-state] RPC refused:', rpcRes.error, rpcRes.code || '');
          }
          res.status(400).json({
            error: 'Failed to save music state',
            code: rpcRes.code || 'SAVE_FAILED',
          });
          return;
        }

        // If no error but also no result, fail explicitly
        res.status(500).json({
          error: 'Authoritative music state persistence failed',
          code: 'PERSISTENCE_FAILED',
        });
      } catch (rpcCallErr) {
        console.error('[sessions/music-state] RPC call exception:', (rpcCallErr as Error).message);
        res.status(500).json({
          error: 'Authoritative music state persistence failed',
          code: 'PERSISTENCE_FAILED',
        });
      }
    } catch (err) {
      console.error('[sessions/music-state] error:', (err as Error).message);
      res.status(failureStatus(err)).json({ error: 'Failed to update music state' });
    }
  }
);

// ─── GET /api/sessions/:id/music-state ───────────────────────────────────────
// Reconciles authoritative playback state on reconnect directly from PostgreSQL
router.get(
  '/:id/music-state',
  requireAuth,
  sessionLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const id = req.params.id as string;
    const userId = req.userId!;

    try {
      const { isParticipant, session } = await getActiveSessionParticipant(id, userId);
      if (!isParticipant || !session || session.status === 'ended') {
        res.status(403).json({ error: 'Not a participant of this session or session ended' });
        return;
      }

      // Authoritative read directly from PostgreSQL session_music_state
      const { data: dbState, error: dbErr } = await supabase
        .from('session_music_state')
        .select('*')
        .eq('session_id', id)
        .maybeSingle();

      if (dbErr) {
        console.error('[sessions/music-state:get] DB fetch error:', dbErr.message);
        res.status(500).json({
          error: 'Failed to retrieve authoritative music state',
          code: 'DATABASE_ERROR',
        });
        return;
      }

      if (dbState) {
        const state = mapDbRowToMusicSnapshot(dbState);
        // Non-blocking auxiliary sync to Redis
        redisService.setMusicStateIfNewer(`session:${id}:music_state`, state, 86400).catch(() => {});
        res.json({ active: true, state });
        return;
      }

      res.json({ active: false, state: null });
    } catch (err) {
      console.error('[sessions/music-state:get] error:', (err as Error).message);
      res.status(failureStatus(err)).json({ error: 'Failed to retrieve music state' });
    }
  }
);

// ─── POST /api/sessions/:id/destination ─────────────────────────────────────
// Anyone in the drive may set/change/clear the shared destination.
// Attribution (authenticated actor) + other-person cooldown +
// destination_version CAS. See lib/groupSemantics.
router.post(
  '/:id/destination',
  requireAuth,
  sessionLimiter,
  sessionActionLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const id = req.params.id as string;
    const userId = req.userId!;
    const body = req.body as {
      destinationName?: string | null;
      destinationLat?: number | null;
      destinationLng?: number | null;
      clear?: boolean;
    };
    const clearing = body.clear === true || body.destinationName === null;
    const destinationName = typeof body.destinationName === 'string' ? body.destinationName.trim() : '';
    const destinationLat = typeof body.destinationLat === 'number' && isFinite(body.destinationLat) ? body.destinationLat : null;
    const destinationLng = typeof body.destinationLng === 'number' && isFinite(body.destinationLng) ? body.destinationLng : null;

    if (!clearing && !destinationName) {
      res.status(400).json({ error: 'Valid destinationName is required' });
      return;
    }
    if (!clearing && destinationName.length > 200) {
      res.status(400).json({ error: 'destinationName is too long' });
      return;
    }
    if (!clearing && (destinationLat === null || destinationLng === null)) {
      // Coordinates are required so join/recovery never have to guess them by re-geocoding the name.
      res.status(400).json({ error: 'destinationLat and destinationLng are required' });
      return;
    }
    if (
      !clearing &&
      ((destinationLat as number) < -90 ||
        (destinationLat as number) > 90 ||
        (destinationLng as number) < -180 ||
        (destinationLng as number) > 180)
    ) {
      res.status(400).json({ error: 'destination coordinates out of range' });
      return;
    }

    try {
      // Anyone in the drive may change the shared destination.
      // Membership first (IDOR: outsiders learn nothing), then
      // the other-person cooldown, then a version CAS so two
      // simultaneous changes cannot both land. Attribution is
      // always the authenticated actor — body fields naming a
      // setter are ignored.
      const sessionSelect = async (withAttribution: boolean): Promise<any> =>
        supabase
          .from('sessions')
          .select(
            (withAttribution
              ? 'id, creator_id, partner_id, status, destination_version, destination_name, destination_lat, destination_lng, destination_set_by, destination_set_at'
              : 'id, creator_id, partner_id, status, destination_version, destination_name, destination_lat, destination_lng') as any
          )
          .eq('id', id)
          .maybeSingle();
      let { data: session, error: findErr } = await sessionSelect(true);
      let attributionAvailable = true;
      if (findErr && isMissingGroupSemanticsColumn(findErr)) {
        attributionAvailable = false;
        ({ data: session, error: findErr } = await sessionSelect(false));
      }

      assertLookupAnswered(findErr, 'session');
      if (findErr || !session) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }
      if (!(await isSessionParticipant(session, userId))) {
        res.status(403).json({ error: 'Active session membership required', code: 'NOT_PARTICIPANT' });
        return;
      }
      if (session.status === 'ended') {
        res.status(410).json({ error: 'Session has ended' });
        return;
      }

      // Already exactly this: nothing to change, so no new version
      // (it would close open route suggestions) and no cooldown.
      const unchanged = clearing
        ? session.destination_name === null
        : session.destination_name === destinationName &&
          session.destination_lat === destinationLat &&
          session.destination_lng === destinationLng;
      if (unchanged) {
        res.json({
          success: true,
          destinationName: clearing ? null : destinationName,
          destinationLat: clearing ? null : destinationLat,
          destinationLng: clearing ? null : destinationLng,
          destinationVersion: Number(session.destination_version ?? 0),
          destinationSetBy: (session as any).destination_set_by ?? null,
          destinationSetAt: (session as any).destination_set_at ?? null,
        });
        return;
      }

      const nowMs = Date.now();
      if (attributionAvailable) {
        const lastChangedAtMs = (session as any).destination_set_at
          ? new Date((session as any).destination_set_at).getTime()
          : null;
        const cooldown = destinationCooldown({
          lastChangedBy: (session as any).destination_set_by ?? null,
          lastChangedAtMs,
          actorId: userId,
          nowMs,
        });
        if (!cooldown.allowed) {
          res.status(429).json({
            error: 'Destination was just changed by another driver; please wait.',
            code: 'DESTINATION_COOLDOWN',
            retryAfterMs: cooldown.retryAfterMs,
          });
          return;
        }
      }

      const currentVersion = Number(session.destination_version ?? 0);
      const nextVersion = currentVersion + 1;
      const baseUpdate = clearing
        ? { destination_name: null, destination_lat: null, destination_lng: null, destination_version: nextVersion }
        : { destination_name: destinationName, destination_lat: destinationLat, destination_lng: destinationLng, destination_version: nextVersion };
      const runUpdate = (update: Record<string, unknown>) =>
        supabase
          .from('sessions')
          .update(update)
          .eq('id', id)
          .eq('destination_version', currentVersion)
          .select('destination_version')
          .maybeSingle();

      let { data: updatedDest, error: updateErr } = await runUpdate(
        attributionAvailable
          ? {
              ...baseUpdate,
              destination_set_by: userId,
              destination_set_at: new Date(nowMs).toISOString(),
            }
          : baseUpdate
      );
      if (updateErr && attributionAvailable && isMissingGroupSemanticsColumn(updateErr)) {
        attributionAvailable = false;
        ({ data: updatedDest, error: updateErr } = await runUpdate(baseUpdate));
      }

      if (updateErr) {
        console.error('[sessions/destination] update error:', updateErr.message);
        res.status(500).json({ error: 'Failed to update destination', code: 'DATABASE_ERROR' });
        return;
      }

      if (!updatedDest) {
        res.status(409).json({
          error: 'Destination was updated concurrently; please retry.',
          code: 'VERSION_CONFLICT',
        });
        return;
      }

      res.json({
        success: true,
        destinationName: clearing ? null : destinationName,
        destinationLat: clearing ? null : destinationLat,
        destinationLng: clearing ? null : destinationLng,
        destinationVersion: nextVersion,
        destinationSetBy: attributionAvailable ? userId : null,
        destinationSetAt: attributionAvailable
          ? new Date(nowMs).toISOString()
          : null,
      });
    } catch (err) {
      console.error('[sessions/destination] error:', (err as Error).message);
      res.status(failureStatus(err)).json({ error: 'Failed to update destination' });
    }
  }
);

// ─── POST /api/sessions/:id/route-proposal ──────────────────────────────────
// Persists an alternative route proposal.
// STRICT PRIVACY: Enforces explicit allowlisted schema and rejects any coordinate payload.
router.post(
  ['/:id/route-proposal', '/:id/route-proposals'],
  requireAuth,
  sessionLimiter,
  sessionActionLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const id = req.params.id as string;
    const userId = req.userId!;

    // Strict Privacy enforcement via schema allowlist
    const validation = validateRouteProposalBody(req.body);
    if (!validation.isValid || !validation.data) {
      res.status(400).json({
        error: validation.error || 'Invalid route proposal payload',
        code: validation.isPrivacyViolation ? 'PRIVACY_VIOLATION' : 'VALIDATION_ERROR',
      });
      return;
    }

    try {
      const { isParticipant, session } = await getActiveSessionParticipant(id, userId);
      if (!isParticipant || !session || session.status !== 'active') {
        res.status(403).json({ error: 'Session is not active or unauthorized' });
        return;
      }

      const currentDestVer = Number(session.destination_version ?? 0);
      if (
        validation.data.destinationVersion !== undefined &&
        validation.data.destinationVersion !== currentDestVer
      ) {
        res.status(409).json({
          error: 'Route proposal calculated against an obsolete destination version',
          code: 'DESTINATION_OBSOLETE',
        });
        return;
      }

      // Persist under the id already broadcast to the partner (see
      // validator). Legacy clients without one get a server id.
      const proposalId =
        validation.data.proposalId ??
        `prop-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
      const now = Date.now();
      const expiresAtMs = now + 120_000; // 2-minute decision window

      // Determine proposer display name securely from session membership
      const proposerName = await displayNameForMember(session, userId);

      const proposal: RouteProposal = {
        id: proposalId,
        proposalId,
        sessionId: id,
        createdBy: userId,
        proposerUserId: userId,
        proposerName,
        destinationVersion: currentDestVer,
        destinationName: validation.data.destinationName,
        alternativeRouteSummary: validation.data.alternativeRouteSummary,
        routeId: validation.data.routeId,
        routeTitle: validation.data.routeTitle,
        corridorRoads: validation.data.corridorRoads,
        routeSummary: {
          summary: validation.data.alternativeRouteSummary,
          distanceMeters: validation.data.distanceMeters,
          durationSeconds: validation.data.durationSeconds,
          deltaDistanceMeters: validation.data.deltaDistanceMeters,
          deltaDurationSeconds: validation.data.deltaDurationSeconds,
          routeId: validation.data.routeId,
          routeTitle: validation.data.routeTitle,
          corridorRoads: validation.data.corridorRoads,
        },
        deltaDistanceMeters: validation.data.deltaDistanceMeters,
        deltaDurationSeconds: validation.data.deltaDurationSeconds,
        status: 'pending',
        expiresAt: new Date(expiresAtMs).toISOString(),
        createdAt: new Date(now).toISOString(),
      };

      // 1. Persistent DB write first — MUST succeed before publishing or reporting success
      // ignoreDuplicates: a retried create for the same broadcast id
      // must not resurrect a proposal already decided/expired.
      const { error: dbErr } = await supabase.from('session_route_proposals').upsert(
        {
          id: proposal.id,
          session_id: id,
          created_by: userId,
          destination_version: proposal.destinationVersion,
          destination_name: proposal.destinationName,
          route_summary: proposal.routeSummary,
          status: proposal.status,
          expires_at: proposal.expiresAt,
          created_at: proposal.createdAt,
        },
        { ignoreDuplicates: true }
      );

      if (dbErr) {
        console.error('[sessions/route-proposal] DB write failed:', dbErr.message);
        res.status(500).json({ error: 'Failed to persist route proposal', code: 'DATABASE_ERROR' });
        return;
      }

      // 2. High-speed cache write in Redis (best-effort after committed DB write)
      try {
        await redisService.set(
          `session:${id}:active_route_proposal`,
          JSON.stringify(proposal),
          150
        );
      } catch (redisErr) {
        console.warn('[sessions/route-proposal] Redis cache write failed after DB commit:', (redisErr as Error).message);
      }

      res.status(201).json({ success: true, proposal });
    } catch (err) {
      console.error('[sessions/route-proposal] error:', (err as Error).message);
      res.status(failureStatus(err)).json({ error: 'Failed to create route proposal' });
    }
  }
);

// ─── POST /api/sessions/:id/route-proposal/:proposalId/decision ─────────────
// Records ONE member's local vote via decide_route_proposal RPC.
// Local-decide + tally: the vote never binds the group, never
// flips the proposal globally, never touches the destination.
// First vote per member wins; repeats return the recorded vote.
router.post(
  ['/:id/route-proposal/:proposalId/decision', '/:id/route-proposals/:proposalId/decision'],
  requireAuth,
  sessionLimiter,
  sessionActionLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const id = req.params.id as string;
    const proposalId = req.params.proposalId as string;
    const userId = req.userId!;
    const { decision } = req.body as { decision?: 'accepted' | 'rejected' };

    if (decision !== 'accepted' && decision !== 'rejected') {
      res.status(400).json({ error: 'Invalid decision: must be "accepted" or "rejected"' });
      return;
    }

    try {
      // Authoritative PostgreSQL RPC decide_route_proposal ONLY — no non-atomic fallback
      const { data: rpcRes, error: rpcErr } = await supabase.rpc('decide_route_proposal', {
        p_session_id: id,
        p_proposal_id: proposalId,
        p_responder_id: userId,
        p_decision: decision,
      });

      if (rpcErr || !rpcRes) {
        console.error('[sessions/route-proposal:decision] RPC execution failed:', rpcErr?.message);
        res.status(500).json({ error: 'Failed to record route decision', code: 'DATABASE_ERROR' });
        return;
      }

      if (rpcRes.success === false) {
        switch (rpcRes.code) {
          case 'NOT_FOUND':
            res.status(404).json({ error: 'Route proposal not found' });
            return;
          case 'SELF_DECISION':
            res.status(403).json({ error: 'Proposer cannot decide on their own route proposal', code: 'SELF_DECISION' });
            return;
          case 'UNAUTHORIZED':
            // Non-participant (or cross-session): no proposal data.
            res.status(403).json({ error: 'Not a participant of this session', code: 'NOT_PARTICIPANT' });
            return;
          case 'SESSION_NOT_ACTIVE':
            res.status(410).json({ error: 'Session is not active', code: 'SESSION_NOT_ACTIVE' });
            return;
          case 'EXPIRED':
            res.status(410).json({ error: 'Route proposal has expired' });
            return;
          case 'ALREADY_DECIDED':
            res.status(409).json({ error: 'Route proposal is already decided' });
            return;
          case 'DESTINATION_OBSOLETE':
            res.status(409).json({
              error: 'Route proposal destination version does not match current session destination',
              code: 'DESTINATION_OBSOLETE',
              sessionDestinationVersion: rpcRes.sessionDestinationVersion,
              proposalDestinationVersion: rpcRes.proposalDestinationVersion,
            });
            return;
          default:
            res.status(400).json({ error: 'Could not record route decision' });
            return;
        }
      }

      const tally = normalizeVoteTally(rpcRes.tally, rpcRes.decision ?? decision);
      const recordedDecision =
        rpcRes.decision === 'accepted' || rpcRes.decision === 'rejected'
          ? rpcRes.decision
          : decision;
      const decidedProposal = {
        ...normalizeRouteProposal(rpcRes.proposal),
        tally,
      };

      // Best-effort cache update in Redis; Redis failure must NOT
      // fail the committed vote. The proposal stays pending for
      // members who have not voted yet.
      try {
        await redisService.set(
          `session:${id}:active_route_proposal`,
          JSON.stringify(decidedProposal),
          150
        );
      } catch (redisErr) {
        console.warn('[route-proposal:decision] Redis cache update failed after committed RPC:', (redisErr as Error).message);
      }

      res.json({
        success: true,
        proposalId,
        decision: recordedDecision,
        duplicate: Boolean(rpcRes.duplicate),
        tally,
        proposal: decidedProposal,
      });
    } catch (err) {
      console.error('[sessions/route-proposal:decision] error:', (err as Error).message);
      res.status(failureStatus(err)).json({ error: 'Failed to record route decision' });
    }
  }
);

// ─── GET /api/sessions/:id/route-proposals/active ────────────────────────────
// Retrieves any active route proposal pending decision
router.get(
  '/:id/route-proposals/active',
  requireAuth,
  sessionLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const id = req.params.id as string;
    const userId = req.userId!;

    try {
      const { isParticipant, session } = await getActiveSessionParticipant(id, userId);
      if (!isParticipant || !session || session.status !== 'active') {
        res.status(403).json({ error: 'Not an active participant of this session' });
        return;
      }

      // A proposal is "active for me" only if someone else made
      // it and I have not voted yet. Votes/tally come from the
      // votes table (counts only); pre-migration, the table is
      // absent and this degrades to the legacy pending check.
      const voteStateFor = async (
        proposalIds: string[]
      ): Promise<{ votedIds: Set<string>; tallies: Map<string, ProposalVoteTally> }> => {
        const votedIds = new Set<string>();
        const tallies = new Map<string, ProposalVoteTally>();
        if (proposalIds.length === 0) return { votedIds, tallies };
        const { data: voteRows, error: voteErr } = await supabase
          .from('session_route_proposal_votes')
          .select('proposal_id, voter_id, decision')
          .eq('session_id', id)
          .in('proposal_id', proposalIds);
        if (voteErr || !voteRows) return { votedIds, tallies };
        const byProposal = new Map<string, { decision: unknown }[]>();
        for (const row of voteRows as any[]) {
          if (row.voter_id === userId) votedIds.add(row.proposal_id);
          const list = byProposal.get(row.proposal_id) ?? [];
          list.push({ decision: row.decision });
          byProposal.set(row.proposal_id, list);
        }
        for (const [pid, rows] of byProposal) {
          tallies.set(pid, tallyProposalVotes(rows));
        }
        return { votedIds, tallies };
      };

      // Check Redis cache first (< 0.1ms)
      const cached = await redisService.get(`session:${id}:active_route_proposal`);
      if (cached) {
        const proposal = normalizeRouteProposal(typeof cached === 'string' ? JSON.parse(cached) : cached);
        const isExpired = new Date(proposal.expiresAt).getTime() <= Date.now();
        if (
          !isExpired &&
          proposal.status === 'pending' &&
          proposal.createdBy !== userId
        ) {
          const { votedIds, tallies } = await voteStateFor([proposal.id]);
          if (!votedIds.has(proposal.id)) {
            res.json({
              proposal: { ...proposal, tally: tallies.get(proposal.id) ?? proposal.tally },
            });
            return;
          }
        }
      }

      // Fallback to Supabase database: newest few pending, first
      // one that is not mine and not already voted on by me.
      const nowIso = new Date().toISOString();
      const { data: dbProps, error: dbErr } = await supabase
        .from('session_route_proposals')
        .select('*')
        .eq('session_id', id)
        .eq('status', 'pending')
        .neq('created_by', userId)
        .gt('expires_at', nowIso)
        .order('created_at', { ascending: false })
        .limit(5);

      if (dbErr) {
        console.warn('[route-proposals:active] DB fetch error:', dbErr.message);
      }

      const candidates = (dbProps ?? []) as any[];
      if (candidates.length > 0) {
        const { votedIds, tallies } = await voteStateFor(
          candidates.map((c) => c.id)
        );
        const dbProp = candidates.find((c) => !votedIds.has(c.id));
        if (dbProp) {
          const proposerName = await displayNameForMember(session, dbProp.created_by);
          const proposal = {
            ...mapDbRowToRouteProposal(dbProp, proposerName),
            tally: tallies.get(dbProp.id),
          };
          await redisService.set(
            `session:${id}:active_route_proposal`,
            JSON.stringify(proposal),
            120
          );
          res.json({ proposal });
          return;
        }
      }

      res.json({ proposal: null });
    } catch (err) {
      console.error('[sessions/route-proposal:active] error:', (err as Error).message);
      res.status(failureStatus(err)).json({ error: 'Failed to retrieve active route proposal' });
    }
  }
);

export default router;
