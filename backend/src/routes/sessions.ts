import { Router, Request, Response } from 'express';
import { withAsyncErrors, bodyString } from '../lib/asyncRoutes';
import { sanitizeSongMetadata, snapshotIdentity, parseMusicStateBody } from '../lib/musicMetadata';
import supabase from '../services/supabaseClient';
import { requireAuth } from '../middleware/auth';
import { sessionLimiter, joinLimiter, createLimiter } from '../middleware/rateLimit';
import { sessionProGrant } from '../services/proAccess';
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

async function getUniqueCode(): Promise<string> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = generateCode();
    const { data } = await supabase
      .from('sessions')
      .select('id')
      .eq('code', code)
      .eq('status', 'waiting')
      .maybeSingle();
    if (!data) return code;
  }
  throw new Error('Could not generate unique session code');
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

      const { data: session, error: sessionError } = await supabase
        .from('sessions')
        .insert({
          code,
          creator_id: userId,
          status: 'waiting',
          creator_last_seen_at: nowIso,
        })
        .select('id, code')
        .single();

      if (sessionError || !session) {
        console.error(`[sessions/create][${reqId}] DB insert error:`, sessionError?.message, sessionError?.code);
        res.status(500).json({
          error: 'Failed to create session',
          code: sessionError?.code || 'DB_ERROR',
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
        session: {
          id: session.id,
          code: session.code,
          status: 'waiting',
        },
      });
    } catch (err) {
      console.error(`[sessions/create][${reqId}] unexpected error:`, (err as Error).message);
      res.status(500).json({ error: 'Session creation failed', code: 'INTERNAL_ERROR' });
    }
  }
);

// ─── POST /api/sessions/join ──────────────────────────────────────────────────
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
    const code = rawCode;
    const userId = req.userId!;

    if (!displayName || displayName.length < 1) {
      res.status(400).json({ error: 'Display name is required', code: 'VALIDATION_ERROR' });
      return;
    }
    if (!code || code.trim().length !== 6) {
      res.status(400).json({ error: 'Invalid session code format', code: 'VALIDATION_ERROR' });
      return;
    }

    try {
      // Find the session with eager-loaded creator profile (eliminates N+1 user roundtrip)
      const { data: session, error: findError } = await supabase
        .from('sessions')
        .select(`
          id, creator_id, partner_id, status, created_at,
          destination_name, destination_lat, destination_lng, destination_version,
          creator:users!sessions_creator_id_fkey(display_name)
        `)
        .eq('code', code.trim().toUpperCase())
        .eq('status', 'waiting')
        .maybeSingle();

      if (findError) {
        console.error(`[sessions/join][${reqId}] find error:`, findError.message, findError.code);
        res.status(500).json({ error: 'Database error', code: findError.code || 'DB_ERROR' });
        return;
      }

      if (!session) {
        // Log every refusal: join failures used to be invisible in the
        // backend logs, making "works on create, fails on join" cases
        // undiagnosable after the fact.
        console.warn(`[sessions/join][${reqId}] REFUSED code=${code.trim().toUpperCase().slice(0, 2)}•• user=${userId} reason=NOT_FOUND_OR_NOT_WAITING`);
        res.status(404).json({ error: 'Session not found or already started', code: 'SESSION_NOT_FOUND' });
        return;
      }

      // Check waiting-session expiry. Was 30 minutes — too short for
      // real coordination (the other driver may need to install, update,
      // or simply get to their phone), and a late join attempt used to
      // surface as a misleading "no drive with that code". 2 hours is
      // still bounded enough to retire abandoned codes.
      const sessionCreatedAt = new Date(session.created_at).getTime();
      const waitingWindowMs = 2 * 60 * 60 * 1000;
      if (Date.now() - sessionCreatedAt > waitingWindowMs) {
        console.warn(`[sessions/join][${reqId}] REFUSED code=${code.trim().toUpperCase().slice(0, 2)}•• user=${userId} reason=SESSION_EXPIRED session=${session.id} created_at=${session.created_at}`);
        // Expire session server-side
        await supabase
          .from('sessions')
          .update({
            status: 'ended',
            ended_at: new Date().toISOString(),
            termination_reason: 'waiting_timeout',
          })
          .eq('id', session.id);

        res.status(410).json({ error: 'Session expired — create a new session', code: 'SESSION_EXPIRED' });
        return;
      }

      if (session.partner_id) {
        console.warn(`[sessions/join][${reqId}] REFUSED code=${code.trim().toUpperCase().slice(0, 2)}•• user=${userId} reason=SESSION_FULL session=${session.id}`);
        res.status(409).json({ error: 'Session is already full', code: 'SESSION_FULL' });
        return;
      }

      if (session.creator_id === userId) {
        console.warn(`[sessions/join][${reqId}] REFUSED code=${code.trim().toUpperCase().slice(0, 2)}•• user=${userId} reason=CANNOT_JOIN_OWN_SESSION session=${session.id}`);
        res.status(400).json({ error: 'Cannot join your own session', code: 'CANNOT_JOIN_OWN_SESSION' });
        return;
      }

      await upsertUser(userId, displayName.trim());

      const now = Date.now();
      const activatedAt = new Date(now).toISOString();
      const leaseExpiresAt = new Date(now + 6 * 60 * 60 * 1000).toISOString(); // 6-hour renewable lease
      const maxExpiresAt = new Date(now + 24 * 60 * 60 * 1000).toISOString();   // 24-hour absolute maximum
      const partnerLastSeenAt = activatedAt;

      // Atomic claim (audit F4): the update only lands while the
      // session is still waiting AND unclaimed, so two concurrent
      // joiners cannot both succeed — the loser's update matches
      // zero rows and gets a clean SESSION_FULL with no session UUID
      // or destination leaked. Previously the update filtered only
      // by id: both joiners got 200 + UUID + destination and the
      // second silently overwrote partner_id, leaving the displaced
      // joiner broadcasting into the channel.
      const { data: claimed, error: updateError } = await supabase
        .from('sessions')
        .update({
          partner_id: userId,
          status: 'active',
          activated_at: activatedAt,
          lease_expires_at: leaseExpiresAt,
          max_expires_at: maxExpiresAt,
          partner_last_seen_at: partnerLastSeenAt,
        })
        .eq('id', session.id)
        .eq('status', 'waiting')
        .is('partner_id', null)
        .select('id');

      if (updateError) {
        console.error(`[sessions/join][${reqId}] update error:`, updateError.message, updateError.code);
        res.status(500).json({ error: 'Failed to join session', code: updateError.code || 'DB_ERROR' });
        return;
      }

      if (!claimed || claimed.length === 0) {
        console.warn(`[sessions/join][${reqId}] REFUSED user=${userId} reason=SESSION_FULL_RACE session=${session.id}`);
        res.status(409).json({ error: 'Session is already full', code: 'SESSION_FULL' });
        return;
      }

      // Extract eager-loaded creator display name (no extra query)
      const creatorDisplayName = embeddedDisplayName(session.creator) ?? 'Driver';

      console.log(`[sessions/join][${reqId}] User ${userId} joined session ${session.id} (code ${code.slice(0, 2)}••)`);

      res.status(200).json({
        sessionId: session.id,
        userId,
        creatorId: session.creator_id,
        partnerName: creatorDisplayName,
        activatedAt,
        leaseExpiresAt,
        maxExpiresAt,
        // Authoritative destination (set by the creator before the joiner arrived, if any).
        // Lets the joiner land directly on the shared destination instead of depending
        // on a one-shot realtime broadcast that can race their channel subscription.
        destinationName: (session as any).destination_name ?? null,
        destinationLat: (session as any).destination_lat ?? null,
        destinationLng: (session as any).destination_lng ?? null,
        destinationVersion: Number((session as any).destination_version ?? 0),
      });
    } catch (err) {
      console.error(`[sessions/join][${reqId}] unexpected error:`, (err as Error).message);
      res.status(500).json({ error: 'Failed to join session', code: 'INTERNAL_ERROR' });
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
      const { data: session, error } = await supabase
        .from('sessions')
        .select(
          `id, code, status, creator_id, partner_id, created_at,
           activated_at, lease_expires_at, max_expires_at, scheduled_end_at,
           checkin_id, creator_last_seen_at, partner_last_seen_at, termination_reason,
           destination_version, destination_name, destination_lat, destination_lng,
           creator:users!sessions_creator_id_fkey(display_name),
           partner:users!sessions_partner_id_fkey(display_name)`
        )
        .eq('id', id)
        .single();

      if (error || !session) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }

      if (session.creator_id !== userId && session.partner_id !== userId) {
        res.status(403).json({ error: 'Not a participant of this session' });
        return;
      }

      const now = Date.now();

      // Check waiting session expiry (2h window — see join route)
      if (session.status === 'waiting') {
        const createdMs = new Date(session.created_at).getTime();
        if (now - createdMs > 2 * 60 * 60 * 1000) {
          const nowIso = new Date(now).toISOString();
          await supabase
            .from('sessions')
            .update({ status: 'ended', ended_at: nowIso, termination_reason: 'waiting_timeout' })
            .eq('id', id);
          res.status(410).json({ error: 'Session expired — create a new session', status: 'ended' });
          return;
        }
      }

      // Check active session lease/max expiry
      if (session.status === 'active') {
        const createdMs = session.created_at ? new Date(session.created_at).getTime() : now;
        const baseAnchorMs = session.activated_at ? new Date(session.activated_at).getTime() : createdMs;
        const maxExpiryMs = session.max_expires_at ? new Date(session.max_expires_at).getTime() : baseAnchorMs + 24 * 60 * 60 * 1000;
        const hardLimitReached = now >= maxExpiryMs || (now - baseAnchorMs >= 24 * 60 * 60 * 1000);
        const leaseExpired = session.lease_expires_at ? new Date(session.lease_expires_at).getTime() <= now : (now - baseAnchorMs >= 6 * 60 * 60 * 1000);
        const scheduledExpired = session.scheduled_end_at ? new Date(session.scheduled_end_at).getTime() <= now : false;

        if (leaseExpired || hardLimitReached || scheduledExpired) {
          const reason = hardLimitReached
            ? 'max_duration_reached'
            : scheduledExpired
            ? 'scheduled_end'
            : 'lease_expired';

          const nowIso = new Date(now).toISOString();
          await Promise.all([
            supabase
              .from('sessions')
              .update({ status: 'ended', ended_at: nowIso, termination_reason: reason })
              .eq('id', id),
            supabase.from('session_locations').delete().eq('session_id', id),
          ]);

          session.status = 'ended';
          session.termination_reason = reason;
        }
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

      res.json({
        id: session.id,
        code: session.code,
        status: session.status,
        creatorId: session.creator_id,
        partnerId: session.partner_id,
        creatorName: embeddedDisplayName(session.creator) ?? 'Driver',
        partnerName: embeddedDisplayName(session.partner),
        destinationVersion: Number(session.destination_version ?? 0),
        destinationName: session.destination_name ?? null,
        destinationLat: (session as any).destination_lat ?? null,
        destinationLng: (session as any).destination_lng ?? null,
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
      res.status(500).json({ error: 'Failed to fetch session' });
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
        .select('creator_id, partner_id, status')
        .eq('id', id)
        .single();
      if (error || !session) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }
      if (session.creator_id !== userId && session.partner_id !== userId) {
        res.status(403).json({ error: 'Not a participant of this session' });
        return;
      }
      const grant = await sessionProGrant(session, userId);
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
      res.status(500).json({ error: 'Failed to verify Pro grant' });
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
      const { data: session, error: findErr } = await supabase
        .from('sessions')
        // Both display names ride the same round-trip as an embed
        // (was a separate users lookup on every heartbeat: 3 → 2 DB
        // calls per heartbeat, the app's highest-volume request).
        .select(
          `id, creator_id, partner_id, status, created_at, activated_at, lease_expires_at, max_expires_at, scheduled_end_at, checkin_id, termination_reason,
           creator:users!sessions_creator_id_fkey(display_name),
           partner:users!sessions_partner_id_fkey(display_name)`
        )
        .eq('id', id)
        .single();

      if (findErr || !session) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }

      const isCreator = session.creator_id === userId;
      const isPartner = session.partner_id === userId;

      if (!isCreator && !isPartner) {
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
      const sessionCreatedMs = session.created_at ? new Date(session.created_at).getTime() : now;
      const baseAnchorMs = session.activated_at ? new Date(session.activated_at).getTime() : sessionCreatedMs;

      // Check if session has expired
      if (session.status === 'active') {
        const maxExpiryMs = session.max_expires_at
          ? new Date(session.max_expires_at).getTime()
          : baseAnchorMs + 24 * 60 * 60 * 1000;
        const hardLimitReached = now >= maxExpiryMs || (now - baseAnchorMs >= 24 * 60 * 60 * 1000);
        const leaseExpired = session.lease_expires_at
          ? new Date(session.lease_expires_at).getTime() <= now
          : now - baseAnchorMs >= 6 * 60 * 60 * 1000; // 6h fallback from activation/creation
        const scheduledExpired = session.scheduled_end_at && new Date(session.scheduled_end_at).getTime() <= now;

        if (leaseExpired || hardLimitReached || scheduledExpired) {
          const reason = hardLimitReached
            ? 'max_duration_reached'
            : scheduledExpired
            ? 'scheduled_end'
            : 'lease_expired';

          await Promise.all([
            supabase
              .from('sessions')
              .update({ status: 'ended', ended_at: nowIso, termination_reason: reason })
              .eq('id', id),
            supabase.from('session_locations').delete().eq('session_id', id),
          ]);

          res.json({
            status: 'ended',
            terminationReason: reason,
          });
          return;
        }
      }

      // Update participant heartbeat timestamp (only while active)
      const updateData: Record<string, string> = {};
      if (isCreator) {
        updateData.creator_last_seen_at = nowIso;
      } else {
        updateData.partner_last_seen_at = nowIso;
      }

      await supabase.from('sessions').update(updateData).eq('id', id).eq('status', 'active');

      // Partner presence rides the heartbeat: presence otherwise
      // depends entirely on the realtime PARTNER_JOINED broadcast,
      // and if that channel never subscribes (or the broadcast is
      // missed), the other driver's UI sits on "Waiting for partner"
      // forever even though the server knows the partner is there.
      // The 20s heartbeat now converges the UI to the server's truth.
      const otherId = isCreator ? session.partner_id : session.creator_id;
      const partnerName: string | null = session.partner_id
        ? embeddedDisplayName(isCreator ? session.partner : session.creator)
        : null;

      res.json({
        status: session.status,
        leaseExpiresAt: session.lease_expires_at,
        maxExpiresAt: session.max_expires_at,
        scheduledEndAt: session.scheduled_end_at,
        checkinId: session.checkin_id,
        partnerId: session.partner_id ? otherId : null,
        partnerName: session.partner_id ? partnerName : null,
        partnerConnected: Boolean(session.partner_id) && session.status === 'active',
      });
    } catch (err) {
      console.error('[sessions/heartbeat] error:', (err as Error).message);
      res.status(500).json({ error: 'Heartbeat failed' });
    }
  }
);

// ─── POST /api/sessions/:id/decision ──────────────────────────────────────────
// Handles global continuation/termination decision (either participant can act)
router.post(
  '/:id/decision',
  requireAuth,
  sessionLimiter,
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
        .select('id, creator_id, partner_id, status, created_at, activated_at, lease_expires_at, max_expires_at, scheduled_end_at, checkin_id')
        .eq('id', id)
        .single();

      if (findErr || !session) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }

      if (session.creator_id !== userId && session.partner_id !== userId) {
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
      const nowIso = new Date(now).toISOString();

      // Explicit "End now" always wins and immediately ends the session
      if (action === 'end_now') {
        await Promise.all([
          supabase
            .from('sessions')
            .update({ status: 'ended', ended_at: nowIso, termination_reason: 'user_ended' })
            .eq('id', id),
          supabase.from('session_locations').delete().eq('session_id', id),
        ]);

        res.json({ status: 'ended', terminationReason: 'user_ended' });
        return;
      }

      // Check if session has already reached absolute deadline or expired before decision
      const baseAnchorMs = session.activated_at
        ? new Date(session.activated_at).getTime()
        : session.created_at
        ? new Date(session.created_at).getTime()
        : now;
      const maxExpiryMs = session.max_expires_at
        ? new Date(session.max_expires_at).getTime()
        : baseAnchorMs + 24 * 60 * 60 * 1000;

      const hardLimitReached = now >= maxExpiryMs || (now - baseAnchorMs >= 24 * 60 * 60 * 1000);
      const leaseExpired = session.lease_expires_at
        ? new Date(session.lease_expires_at).getTime() <= now
        : now - baseAnchorMs >= 6 * 60 * 60 * 1000;

      if (hardLimitReached || leaseExpired) {
        const reason = hardLimitReached ? 'max_duration_reached' : 'lease_expired';
        await Promise.all([
          supabase
            .from('sessions')
            .update({ status: 'ended', ended_at: nowIso, termination_reason: reason })
            .eq('id', id),
          supabase.from('session_locations').delete().eq('session_id', id),
        ]);

        res.status(410).json({ status: 'ended', terminationReason: reason, error: 'Session has already expired' });
        return;
      }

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
      const { data: updated, error: updateErr } = await supabase
        .from('sessions')
        .update({
          lease_expires_at: newLeaseExpiresAt,
          scheduled_end_at: newScheduledEndAt,
          checkin_id: checkinId || `checkin-${Date.now()}`,
        })
        .eq('id', id)
        .eq('status', 'active')
        .select('id, status, lease_expires_at, max_expires_at, scheduled_end_at, checkin_id')
        .maybeSingle();

      if (updateErr) {
        console.error('[sessions/decision] update error:', updateErr);
        res.status(500).json({ error: 'Failed to record session decision' });
        return;
      }

      if (!updated) {
        // If no row updated, session was already ended by concurrent request or cleanup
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
      res.status(500).json({ error: 'Failed to process decision' });
    }
  }
);

// ─── PATCH /api/sessions/:id/end ─────────────────────────────────────────────
router.patch(
  '/:id/end',
  requireAuth,
  sessionLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const { id } = req.params;
    const userId = req.userId!;
    const nowIso = new Date().toISOString();

    try {
      const { data: session, error: findError } = await supabase
        .from('sessions')
        .select('id, creator_id, partner_id, status, destination_version, destination_name')
        .eq('id', id)
        .single();

      if (findError || !session) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }

      if (session.creator_id !== userId && session.partner_id !== userId) {
        res.status(403).json({ error: 'Not a participant of this session' });
        return;
      }

      if (session.status === 'ended') {
        res.json({ message: 'Session already ended' });
        return;
      }

      // End session + delete location data immediately (privacy cleanup)
      const [{ error: sessionErr }, { error: locationErr }] = await Promise.all([
        supabase
          .from('sessions')
          .update({ status: 'ended', ended_at: nowIso, termination_reason: 'user_ended' })
          .eq('id', id),
        supabase.from('session_locations').delete().eq('session_id', id),
      ]);

      if (sessionErr) {
        console.error('[sessions/end] error:', sessionErr);
        res.status(500).json({ error: 'Failed to end session' });
        return;
      }

      if (locationErr) {
        console.warn('[sessions/end] location cleanup error:', locationErr.message);
      }

      res.json({ message: 'Session ended' });
    } catch (err) {
      console.error('[sessions/end] error:', (err as Error).message);
      res.status(500).json({ error: 'Failed to end session' });
    }
  }
);

// ─── Helper: Verify Session Membership ──────────────────────────────────────
async function getActiveSessionParticipant(
  sessionId: string,
  userId: string
): Promise<{ isParticipant: boolean; session?: any }> {
  const { data: session, error } = await supabase
    .from('sessions')
    .select(
      `id, creator_id, partner_id, status, destination_version, destination_name,
       creator:users!sessions_creator_id_fkey(display_name),
       partner:users!sessions_partner_id_fkey(display_name)`
    )
    .eq('id', sessionId)
    .maybeSingle();

  if (error || !session) return { isParticipant: false };
  const isParticipant = session.creator_id === userId || session.partner_id === userId;
  return { isParticipant, session };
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
      const { data: session } = await supabase
        .from('sessions')
        .select('creator_id, partner_id')
        .eq('id', id)
        .maybeSingle();
      if (!session || (session.creator_id !== userId && session.partner_id !== userId)) {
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
      res.status(500).json({ error: 'Failed to retrieve server time' });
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
  if (raw.destinationName.trim().length > 100) {
    return { isValid: false, error: 'destinationName must be 100 characters or less' };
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
// Creator is ALWAYS the playback authority; partners can request playback changes.
router.post(
  '/:id/music-state',
  requireAuth,
  sessionLimiter,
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

      const playbackAuthorityUserId = session.creator_id; // Creator is ALWAYS authoritative
      const lastRequestedByUserId = userId; // Requesting actor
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
      res.status(500).json({ error: 'Failed to update music state' });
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
      res.status(500).json({ error: 'Failed to retrieve music state' });
    }
  }
);

// ─── POST /api/sessions/:id/destination ─────────────────────────────────────
// Authoritatively updates session destination and atomically increments destination_version
// via the authoritative PostgreSQL RPC update_session_destination.
router.post(
  '/:id/destination',
  requireAuth,
  sessionLimiter,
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
      // Verify membership and read the current version in one roundtrip.
      const { data: session, error: findErr } = await supabase
        .from('sessions')
        .select('id, creator_id, partner_id, status, destination_version')
        .eq('id', id)
        .maybeSingle();

      if (findErr || !session) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }
      if (session.creator_id !== userId && session.partner_id !== userId) {
        res.status(403).json({ error: 'Active session membership required' });
        return;
      }
      if (session.status === 'ended') {
        res.status(410).json({ error: 'Session has ended' });
        return;
      }

      const currentVersion = Number(session.destination_version ?? 0);
      const nextVersion = currentVersion + 1;
      const { data: updatedDest, error: updateErr } = await supabase
        .from('sessions')
        .update(
          clearing
            ? { destination_name: null, destination_lat: null, destination_lng: null, destination_version: nextVersion }
            : { destination_name: destinationName, destination_lat: destinationLat, destination_lng: destinationLng, destination_version: nextVersion }
        )
        .eq('id', id)
        .eq('destination_version', currentVersion)
        .select('destination_version')
        .maybeSingle();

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
      });
    } catch (err) {
      console.error('[sessions/destination] error:', (err as Error).message);
      res.status(500).json({ error: 'Failed to update destination' });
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
      const proposerName =
        session.creator_id === userId
          ? embeddedDisplayName(session.creator) ?? 'Driver'
          : embeddedDisplayName(session.partner) ?? 'Driver';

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
      res.status(500).json({ error: 'Failed to create route proposal' });
    }
  }
);

// ─── POST /api/sessions/:id/route-proposal/:proposalId/decision ─────────────
// Records partner decision on a route proposal with atomic verification via decide_route_proposal RPC.
router.post(
  ['/:id/route-proposal/:proposalId/decision', '/:id/route-proposals/:proposalId/decision'],
  requireAuth,
  sessionLimiter,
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
            res.status(403).json({ error: 'Proposer cannot decide on their own route proposal' });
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

      const decidedProposal = normalizeRouteProposal(rpcRes.proposal);

      // Best-effort cache update in Redis; Redis failure must NOT fail the committed decision
      try {
        await redisService.set(
          `session:${id}:active_route_proposal`,
          JSON.stringify(decidedProposal),
          150
        );
      } catch (redisErr) {
        console.warn('[route-proposal:decision] Redis cache update failed after committed RPC:', (redisErr as Error).message);
      }

      res.json({ success: true, proposalId, decision, proposal: decidedProposal });
    } catch (err) {
      console.error('[sessions/route-proposal:decision] error:', (err as Error).message);
      res.status(500).json({ error: 'Failed to record route decision' });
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

      // Check Redis cache first (< 0.1ms)
      const cached = await redisService.get(`session:${id}:active_route_proposal`);
      if (cached) {
        const proposal = normalizeRouteProposal(typeof cached === 'string' ? JSON.parse(cached) : cached);
        const isExpired = new Date(proposal.expiresAt).getTime() <= Date.now();
        if (!isExpired && proposal.status === 'pending') {
          res.json({ proposal });
          return;
        }
      }

      // Fallback to Supabase database
      const nowIso = new Date().toISOString();
      const { data: dbProp, error: dbErr } = await supabase
        .from('session_route_proposals')
        .select('*')
        .eq('session_id', id)
        .eq('status', 'pending')
        .gt('expires_at', nowIso)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (dbErr) {
        console.warn('[route-proposals:active] DB fetch error:', dbErr.message);
      }

      if (dbProp) {
        const proposerName =
          dbProp.created_by === session.creator_id
            ? embeddedDisplayName(session.creator) ?? 'Driver'
            : embeddedDisplayName(session.partner) ?? 'Driver';
        const proposal = mapDbRowToRouteProposal(dbProp, proposerName);
        await redisService.set(
          `session:${id}:active_route_proposal`,
          JSON.stringify(proposal),
          120
        );
        res.json({ proposal });
        return;
      }

      res.json({ proposal: null });
    } catch (err) {
      console.error('[sessions/route-proposal:active] error:', (err as Error).message);
      res.status(500).json({ error: 'Failed to retrieve active route proposal' });
    }
  }
);

export default router;
