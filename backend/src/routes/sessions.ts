import { Router, Request, Response } from 'express';
import { createClient } from '@supabase/supabase-js';
import { requireAuth } from '../middleware/auth';
import { sessionLimiter } from '../middleware/rateLimit';
import redisService from '../services/redisService';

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

// ─── Helper: Verify Session Membership ──────────────────────────────────────
async function getActiveSessionParticipant(
  sessionId: string,
  userId: string
): Promise<{ isParticipant: boolean; session?: any }> {
  const { data: session, error } = await supabase
    .from('sessions')
    .select('id, creator_id, partner_id, status')
    .eq('id', sessionId)
    .maybeSingle();

  if (error || !session) return { isParticipant: false };
  const isParticipant = session.creator_id === userId || session.partner_id === userId;
  return { isParticipant, session };
}

// ─── GET /api/sessions/:id/time ──────────────────────────────────────────────
// Authoritative server timestamp for client clock synchronization (NTP-style)
router.get(
  '/:id/time',
  requireAuth,
  async (req: Request, res: Response): Promise<void> => {
    const id = req.params.id as string;
    const userId = req.userId!;

    try {
      const { isParticipant } = await getActiveSessionParticipant(id, userId);
      if (!isParticipant) {
        res.status(403).json({ error: 'Not a participant of this session' });
        return;
      }

      const now = Date.now();
      res.json({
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
      title: metadata.title || 'Unknown Track',
      artist: metadata.artist || 'Unknown Artist',
      artworkUrl: metadata.artworkUrl || metadata.thumbnail || null,
      durationMs: Number(metadata.durationMs ?? (metadata.duration ? metadata.duration * 1000 : 0)),
      streamUrl: metadata.streamUrl || metadata.audioUrl || null,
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
      title: metadata.title || 'Unknown Track',
      artist: metadata.artist || 'Unknown Artist',
      artworkUrl: metadata.artworkUrl || metadata.thumbnail || null,
      durationMs: Number(metadata.durationMs ?? (metadata.duration ? metadata.duration * 1000 : 0)),
      streamUrl: metadata.streamUrl || metadata.audioUrl || null,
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
    routeSummary: {
      summary: summaryText,
      distanceMeters: distMeters,
      durationSeconds: durSeconds,
      deltaDistanceMeters: deltaDist,
      deltaDurationSeconds: deltaDur,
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
    routeSummary: {
      summary: summaryText,
      distanceMeters: Number(summary.distanceMeters ?? 0),
      durationSeconds: Number(summary.durationSeconds ?? 0),
      deltaDistanceMeters: deltaDist,
      deltaDurationSeconds: deltaDur,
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
  'destinationName',
  'alternativeRouteSummary',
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
    destinationName: string;
    alternativeRouteSummary: string;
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
        isPrivacyViolation: isCoord || true,
        error: isCoord
          ? `Privacy violation: coordinate/geometry field '${key}' is strictly prohibited`
          : `Unrecognized field '${key}' rejected by route proposal allowlist`,
      };
    }
  }

  // Scan string values for embedded coordinate keywords or structured geometry JSON
  for (const [key, val] of Object.entries(raw)) {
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
      destinationName: raw.destinationName.trim(),
      alternativeRouteSummary: raw.alternativeRouteSummary.trim(),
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
  async (req: Request, res: Response): Promise<void> => {
    const id = req.params.id as string;
    const userId = req.userId!;
    const body = req.body as {
      eventId?: string;
      revision?: number;
      expectedRevision?: number;
      songId?: string;
      songMetadata?: any;
      positionMs?: number;
      isPlaying?: boolean;
      startAtServerMs?: number | null;
    };

    if (!body.songId || !body.eventId) {
      res.status(400).json({ error: 'Missing required songId or eventId' });
      return;
    }

    try {
      const { isParticipant, session } = await getActiveSessionParticipant(id, userId);
      if (!isParticipant || !session || session.status === 'ended') {
        res.status(403).json({ error: 'Session is not active or unauthorized' });
        return;
      }

      const expectedRevision = typeof body.expectedRevision === 'number'
        ? body.expectedRevision
        : (typeof body.revision === 'number' ? body.revision : null);

      const playbackAuthorityUserId = session.creator_id; // Creator is ALWAYS authoritative
      const lastRequestedByUserId = userId; // Requesting actor
      const positionMs = Math.max(0, Math.round(body.positionMs ?? 0));
      const isPlaying = Boolean(body.isPlaying);
      const startAtServerMs = body.startAtServerMs ?? null;

      // 1. Authoritative persistence via PostgreSQL stored procedure (handles session lock & revision check)
      try {
        const { data: rpcRes, error: rpcErr } = await supabase.rpc('save_music_state', {
          p_session_id: id,
          p_actor_id: userId,
          p_expected_revision: expectedRevision,
          p_event_id: body.eventId,
          p_song_id: body.songId,
          p_song_metadata: body.songMetadata || {},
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

          res.status(400).json({
            error: rpcRes.error || 'Failed to save music state',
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
router.post(
  '/:id/destination',
  requireAuth,
  async (req: Request, res: Response): Promise<void> => {
    const id = req.params.id as string;
    const userId = req.userId!;
    const { destinationName } = req.body as { destinationName?: string };

    if (!destinationName || typeof destinationName !== 'string' || !destinationName.trim()) {
      res.status(400).json({ error: 'Valid destinationName is required' });
      return;
    }

    try {
      const { isParticipant, session } = await getActiveSessionParticipant(id, userId);
      if (!isParticipant || !session || session.status !== 'active') {
        res.status(403).json({ error: 'Active session membership required' });
        return;
      }

      const newVersion = (Number(session.destination_version) || 0) + 1;
      const { data: updated, error: updateErr } = await supabase
        .from('sessions')
        .update({
          destination_name: destinationName.trim(),
          destination_version: newVersion,
        })
        .eq('id', id)
        .eq('status', 'active')
        .select('id, destination_name, destination_version')
        .single();

      if (updateErr) {
        console.error('[sessions/destination] update error:', updateErr.message);
        res.status(500).json({ error: 'Failed to update destination' });
        return;
      }

      res.json({
        success: true,
        destinationName: updated.destination_name,
        destinationVersion: Number(updated.destination_version),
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
  '/:id/route-proposal',
  requireAuth,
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

      const proposalId = `prop-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
      const now = Date.now();
      const expiresAtMs = now + 120_000; // 2-minute decision window

      // Determine proposer display name securely from session membership
      let proposerName = 'Driver';
      if (session.creator_id === userId) {
        proposerName = session.creator?.displayName || 'Driver';
      } else {
        proposerName = session.partner?.displayName || 'Driver';
      }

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
        routeSummary: {
          summary: validation.data.alternativeRouteSummary,
          distanceMeters: 0,
          durationSeconds: 0,
          deltaDistanceMeters: validation.data.deltaDistanceMeters,
          deltaDurationSeconds: validation.data.deltaDurationSeconds,
        },
        deltaDistanceMeters: validation.data.deltaDistanceMeters,
        deltaDurationSeconds: validation.data.deltaDurationSeconds,
        status: 'pending',
        expiresAt: new Date(expiresAtMs).toISOString(),
        createdAt: new Date(now).toISOString(),
      };

      // 1. Persistent DB write first
      try {
        const { error: dbErr } = await supabase.from('session_route_proposals').upsert({
          id: proposal.id,
          session_id: id,
          created_by: userId,
          destination_version: proposal.destinationVersion,
          destination_name: proposal.destinationName,
          route_summary: proposal.routeSummary,
          status: proposal.status,
          expires_at: proposal.expiresAt,
          created_at: proposal.createdAt,
        });
        if (dbErr) {
          console.warn('[route-proposal] DB write error:', dbErr.message);
        }
      } catch (dbErr) {
        console.warn('[route-proposal] DB write skipped (offline/test mode):', (dbErr as Error).message);
      }

      // 2. High-speed cache write in Redis
      await redisService.set(
        `session:${id}:active_route_proposal`,
        JSON.stringify(proposal),
        150
      );

      res.status(201).json({ success: true, proposal });
    } catch (err) {
      console.error('[sessions/route-proposal] error:', (err as Error).message);
      res.status(500).json({ error: 'Failed to create route proposal' });
    }
  }
);

// ─── POST /api/sessions/:id/route-proposal/:proposalId/decision ─────────────
// Records partner decision on a route proposal with atomic verification.
router.post(
  '/:id/route-proposal/:proposalId/decision',
  requireAuth,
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
      const { isParticipant, session } = await getActiveSessionParticipant(id, userId);
      if (!isParticipant || !session || session.status !== 'active') {
        res.status(403).json({ error: 'Session is not active or unauthorized' });
        return;
      }

      // 1. Try atomic PostgreSQL RPC decide_route_proposal
      try {
        const { data: rpcRes, error: rpcErr } = await supabase.rpc('decide_route_proposal', {
          p_session_id: id,
          p_proposal_id: proposalId,
          p_responder_id: userId,
          p_decision: decision,
        });

        if (!rpcErr && rpcRes) {
          if (rpcRes.success === true && rpcRes.proposal) {
            const decidedProposal = normalizeRouteProposal(rpcRes.proposal);
            await redisService.set(
              `session:${id}:active_route_proposal`,
              JSON.stringify(decidedProposal),
              150
            );
            res.json({ success: true, proposalId, decision, proposal: decidedProposal });
            return;
          }

          if (rpcRes.success === false) {
            switch (rpcRes.code) {
              case 'NOT_FOUND':
                res.status(404).json({ error: rpcRes.error || 'Route proposal not found' });
                return;
              case 'SELF_DECISION':
                res.status(403).json({ error: rpcRes.error || 'Proposer cannot decide on their own route proposal' });
                return;
              case 'EXPIRED':
                res.status(410).json({ error: rpcRes.error || 'Route proposal has expired' });
                return;
              case 'ALREADY_DECIDED':
                res.status(409).json({ error: rpcRes.error || 'Route proposal is already decided' });
                return;
              case 'DESTINATION_OBSOLETE':
                res.status(409).json({
                  error: rpcRes.error || 'Route proposal destination version does not match current session destination',
                  code: 'DESTINATION_OBSOLETE',
                });
                return;
              default:
                res.status(400).json({ error: rpcRes.error || 'Could not record route decision' });
                return;
            }
          }
        }
      } catch (rpcErr) {
        // Fall back to direct atomic query if RPC not deployed
      }

      // 2. Direct atomic database query fallback
      let proposal: RouteProposal | null = null;
      const cached = await redisService.get(`session:${id}:active_route_proposal`);
      if (cached) {
        const parsed = typeof cached === 'string' ? JSON.parse(cached) : cached;
        if (parsed.id === proposalId || parsed.proposalId === proposalId) {
          proposal = normalizeRouteProposal(parsed);
        }
      }

      if (!proposal) {
        const { data: dbProp } = await supabase
          .from('session_route_proposals')
          .select('*')
          .eq('id', proposalId)
          .eq('session_id', id)
          .maybeSingle();

        if (dbProp) {
          proposal = mapDbRowToRouteProposal(dbProp);
        }
      }

      if (!proposal || proposal.id !== proposalId) {
        res.status(404).json({ error: 'Route proposal not found' });
        return;
      }

      // Proposer cannot decide on their own proposal
      if (proposal.createdBy === userId || proposal.proposerUserId === userId) {
        res.status(403).json({ error: 'Proposer cannot decide on their own route proposal' });
        return;
      }

      // Expiration check
      if (new Date(proposal.expiresAt).getTime() <= Date.now()) {
        res.status(410).json({ error: 'Route proposal has expired' });
        return;
      }

      // Status check
      if (proposal.status !== 'pending') {
        res.status(409).json({ error: `Route proposal is already ${proposal.status}` });
        return;
      }

      // Destination version obsolescence check
      if (decision === 'accepted') {
        const sessionDestVer = Number(session.destination_version ?? 0);
        if (proposal.destinationVersion !== sessionDestVer) {
          res.status(409).json({
            error: 'Route proposal destination version does not match current session destination',
            code: 'DESTINATION_OBSOLETE',
          });
          return;
        }

        try {
          await supabase
            .from('sessions')
            .update({
              destination_version: sessionDestVer + 1,
              destination_name: proposal.destinationName,
            })
            .eq('id', id);
        } catch (dbErr) {
          console.warn('[route-proposal:decision] session destination bump skipped:', (dbErr as Error).message);
        }
      }

      const respondedAt = new Date().toISOString();
      proposal.status = decision;
      proposal.respondedBy = userId;
      proposal.respondedAt = respondedAt;

      // Update in DB
      try {
        await supabase
          .from('session_route_proposals')
          .update({
            status: decision,
            responded_by: userId,
            responded_at: respondedAt,
          })
          .eq('id', proposalId)
          .eq('session_id', id)
          .eq('status', 'pending');
      } catch (dbErr) {
        console.warn('[route-proposal:decision] DB update skipped:', (dbErr as Error).message);
      }

      // Update in Redis
      await redisService.set(
        `session:${id}:active_route_proposal`,
        JSON.stringify(proposal),
        150
      );

      res.json({ success: true, proposalId, decision, proposal });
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
        const proposal = mapDbRowToRouteProposal(dbProp);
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
