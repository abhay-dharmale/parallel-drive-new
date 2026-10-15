import { Router, Request, Response } from 'express';
import { createClient } from '@supabase/supabase-js';
import { requireAuth } from '../middleware/auth';
import { sessionLimiter } from '../middleware/rateLimit';

const router = Router();

// Service-key client — bypasses RLS for server-side session management
const supabaseUrl = process.env.SUPABASE_URL || 'https://placeholder.supabase.co';
const supabaseKey =
  process.env.SUPABASE_SECRET_KEY ||
  process.env.SUPABASE_SERVICE_KEY ||
  'placeholder-service-key';

const supabase = createClient(supabaseUrl, supabaseKey);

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
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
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
  sessionLimiter,
  requireAuth,
  async (req: Request, res: Response): Promise<void> => {
    const reqId = Math.random().toString(36).slice(2, 9);
    const rawName = (req.body as { displayName?: string }).displayName ?? '';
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
      await upsertUser(userId, displayName.trim());

      const code = await getUniqueCode();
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

      console.log(`[sessions/create][${reqId}] Session created: ${session.id} (${session.code}) for user: ${userId}`);

      res.status(201).json({
        sessionId: session.id,
        code: session.code,
        userId,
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
  sessionLimiter,
  requireAuth,
  async (req: Request, res: Response): Promise<void> => {
    const reqId = Math.random().toString(36).slice(2, 9);
    const rawName = (req.body as { displayName?: string; code?: string }).displayName ?? '';
    const rawCode = (req.body as { displayName?: string; code?: string }).code ?? '';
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
      // Find the session
      const { data: session, error: findError } = await supabase
        .from('sessions')
        .select('id, creator_id, partner_id, status, created_at')
        .eq('code', code.trim().toUpperCase())
        .eq('status', 'waiting')
        .maybeSingle();

      if (findError) {
        console.error(`[sessions/join][${reqId}] find error:`, findError.message, findError.code);
        res.status(500).json({ error: 'Database error', code: findError.code || 'DB_ERROR' });
        return;
      }

      if (!session) {
        res.status(404).json({ error: 'Session not found or already started', code: 'SESSION_NOT_FOUND' });
        return;
      }

      // Check 30-minute waiting session expiry
      const sessionCreatedAt = new Date(session.created_at).getTime();
      const thirtyMinutesMs = 30 * 60 * 1000;
      if (Date.now() - sessionCreatedAt > thirtyMinutesMs) {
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
        res.status(409).json({ error: 'Session is already full', code: 'SESSION_FULL' });
        return;
      }

      if (session.creator_id === userId) {
        res.status(400).json({ error: 'Cannot join your own session', code: 'CANNOT_JOIN_OWN_SESSION' });
        return;
      }

      await upsertUser(userId, displayName.trim());

      const now = Date.now();
      const activatedAt = new Date(now).toISOString();
      const leaseExpiresAt = new Date(now + 6 * 60 * 60 * 1000).toISOString(); // 6-hour renewable lease
      const maxExpiresAt = new Date(now + 24 * 60 * 60 * 1000).toISOString();   // 24-hour absolute maximum
      const partnerLastSeenAt = activatedAt;

      // Set partner and activate session atomically with lifecycle timestamps
      const { error: updateError } = await supabase
        .from('sessions')
        .update({
          partner_id: userId,
          status: 'active',
          activated_at: activatedAt,
          lease_expires_at: leaseExpiresAt,
          max_expires_at: maxExpiresAt,
          partner_last_seen_at: partnerLastSeenAt,
        })
        .eq('id', session.id);

      if (updateError) {
        console.error(`[sessions/join][${reqId}] update error:`, updateError.message, updateError.code);
        res.status(500).json({ error: 'Failed to join session', code: updateError.code || 'DB_ERROR' });
        return;
      }

      // Fetch creator display name
      const { data: creator } = await supabase
        .from('users')
        .select('display_name')
        .eq('id', session.creator_id)
        .single();

      console.log(`[sessions/join][${reqId}] User ${userId} joined session ${session.id} (${code})`);

      res.status(200).json({
        sessionId: session.id,
        userId,
        creatorId: session.creator_id,
        partnerName: creator?.display_name ?? 'Driver',
        activatedAt,
        leaseExpiresAt,
        maxExpiresAt,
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

      // Check waiting session expiry
      if (session.status === 'waiting') {
        const createdMs = new Date(session.created_at).getTime();
        if (now - createdMs > 30 * 60 * 1000) {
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

      const creator = (session.creator as unknown as { display_name: string }[] | null)?.[0] ?? null;
      const partner = (session.partner as unknown as { display_name: string }[] | null)?.[0] ?? null;

      res.json({
        id: session.id,
        code: session.code,
        status: session.status,
        creatorId: session.creator_id,
        partnerId: session.partner_id,
        creatorName: creator?.display_name ?? 'Driver',
        partnerName: partner?.display_name ?? null,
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

// ─── POST /api/sessions/:id/heartbeat ─────────────────────────────────────────
router.post(
  '/:id/heartbeat',
  requireAuth,
  async (req: Request, res: Response): Promise<void> => {
    const { id } = req.params;
    const userId = req.userId!;

    try {
      const { data: session, error: findErr } = await supabase
        .from('sessions')
        .select('id, creator_id, partner_id, status, created_at, activated_at, lease_expires_at, max_expires_at, scheduled_end_at, checkin_id, termination_reason')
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

      res.json({
        status: session.status,
        leaseExpiresAt: session.lease_expires_at,
        maxExpiresAt: session.max_expires_at,
        scheduledEndAt: session.scheduled_end_at,
        checkinId: session.checkin_id,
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
  async (req: Request, res: Response): Promise<void> => {
    const { id } = req.params;
    const userId = req.userId!;
    const { action, checkinId } = req.body as {
      action?: 'keep_6h' | 'end_1h' | 'end_2h' | 'end_now';
      checkinId?: string;
    };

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
  async (req: Request, res: Response): Promise<void> => {
    const { id } = req.params;
    const userId = req.userId!;
    const nowIso = new Date().toISOString();

    try {
      const { data: session, error: findError } = await supabase
        .from('sessions')
        .select('id, creator_id, partner_id, status')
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

export default router;
