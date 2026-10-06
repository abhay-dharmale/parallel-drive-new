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

/**
 * Strip HTML tags and control characters from display names.
 * Prevents XSS in partner notification banners.
 */
function sanitizeDisplayName(name: string): string {
  return name
    .replace(/<[^>]*>/g, '')       // strip HTML tags
    .replace(/[<>"'`]/g, '')       // strip remaining angle brackets + quotes
    .replace(/[\x00-\x1F\x7F]/g, '') // strip control characters
    .trim()
    .slice(0, 30);
}

function generateCode(): string {
  // Exclude ambiguous characters: 0, O, I, 1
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
    const { data, error } = await supabase
      .from('sessions')
      .select('id')
      .eq('code', code)
      .eq('status', 'waiting')
      .limit(1)
      .maybeSingle();

    // A lookup error must not be treated as "code is free".
    if (error) {
      throw new Error(`Could not check session code: ${error.message}`);
    }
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
    const rawName = (req.body as { displayName?: string }).displayName ?? '';
    const displayName = sanitizeDisplayName(rawName);
    const userId = req.userId!;

    if (!displayName || displayName.length < 1) {
      res.status(400).json({ error: 'Display name is required' });
      return;
    }
    if (displayName.length > 30) {
      res.status(400).json({ error: 'Display name must be 30 characters or less' });
      return;
    }

    try {
      await upsertUser(userId, displayName.trim());

      // Code generation is checked first, but the final insert must also
      // tolerate a rare race where another request claims the same code.
      let session: { id: string; code: string } | null = null;
      let sessionError: { message: string; code?: string } | null = null;

      for (let attempt = 0; attempt < 5; attempt++) {
        const code = await getUniqueCode();
        const result = await supabase
          .from('sessions')
          .insert({ code, creator_id: userId, status: 'waiting' })
          .select('id, code')
          .single();

        if (result.error) {
          sessionError = result.error as { message: string; code?: string };
          // PostgreSQL unique-constraint violation: regenerate and retry.
          if (sessionError.code === '23505') continue;
          break;
        }

        session = result.data;
        sessionError = null;
        break;
      }

      if (sessionError || !session) {
        console.error('[sessions/create]', sessionError);
        res.status(500).json({ error: 'Failed to create session' });
        return;
      }

      res.status(201).json({
        sessionId: session.id,
        code: session.code,
        userId,
      });
    } catch (err) {
      console.error('[sessions/create] error:', (err as Error).message);
      res.status(500).json({ error: 'Session creation failed' });
    }
  }
);

// ─── POST /api/sessions/join ──────────────────────────────────────────────────
router.post(
  '/join',
  sessionLimiter,
  requireAuth,
  async (req: Request, res: Response): Promise<void> => {
    const rawName = (req.body as { displayName?: string; code?: string }).displayName ?? '';
    const rawCode = (req.body as { displayName?: string; code?: string }).code ?? '';
    const displayName = sanitizeDisplayName(rawName);
    const code = rawCode;
    const userId = req.userId!;

    if (!displayName || displayName.length < 1) {
      res.status(400).json({ error: 'Display name is required' });
      return;
    }
    if (!code || code.trim().length !== 6) {
      res.status(400).json({ error: 'Invalid session code format' });
      return;
    }

    try {
      // Find the session
      const { data: session, error: findError } = await supabase
        .from('sessions')
        .select('id, creator_id, partner_id, status')
        .eq('code', code.trim().toUpperCase())
        .eq('status', 'waiting')
        .maybeSingle();

      if (findError) {
        console.error('[sessions/join] find error:', findError);
        res.status(500).json({ error: 'Database error' });
        return;
      }

      if (!session) {
        res.status(404).json({ error: 'Session not found or already started' });
        return;
      }

      if (session.partner_id) {
        res.status(409).json({ error: 'Session is already full' });
        return;
      }

      if (session.creator_id === userId) {
        res.status(400).json({ error: 'Cannot join your own session' });
        return;
      }

      await upsertUser(userId, displayName.trim());

      // Claim the waiting slot atomically. A second joiner can race
      // with this request, so only the first update that still has a null
      // partner_id is allowed to activate the session.
      const { data: claimedSession, error: updateError } = await supabase
        .from('sessions')
        .update({ partner_id: userId, status: 'active' })
        .eq('id', session.id)
        .eq('status', 'waiting')
        .is('partner_id', null)
        .select('id, partner_id, status')
        .maybeSingle();

      if (updateError) {
        console.error('[sessions/join] update error:', updateError);
        res.status(500).json({ error: 'Failed to join session' });
        return;
      }

      if (!claimedSession) {
        res.status(409).json({ error: 'Session is already full or has already started' });
        return;
      }

      // Fetch creator display name for the joiner to know partner name
      const { data: creator } = await supabase
        .from('users')
        .select('display_name')
        .eq('id', session.creator_id)
        .single();

      res.status(200).json({
        sessionId: session.id,
        userId,
        creatorId: session.creator_id,
        partnerName: creator?.display_name ?? 'Driver',
      });
    } catch (err) {
      console.error('[sessions/join] error:', (err as Error).message);
      res.status(500).json({ error: 'Failed to join session' });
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
          `id, code, status, creator_id, partner_id,
           creator:users!sessions_creator_id_fkey(display_name),
           partner:users!sessions_partner_id_fkey(display_name)`
        )
        .eq('id', id)
        .single();

      if (error || !session) {
        res.status(404).json({ error: 'Session not found' });
        return;
      }

      // Only participants can read session
      if (session.creator_id !== userId && session.partner_id !== userId) {
        res.status(403).json({ error: 'Not a participant of this session' });
        return;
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
      });
    } catch (err) {
      console.error('[sessions/get] error:', (err as Error).message);
      res.status(500).json({ error: 'Failed to fetch session' });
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

    try {
      // Verify user is a participant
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

      // End session + delete location data (privacy cleanup)
      const [{ error: sessionErr }, { error: locationErr }] = await Promise.all([
        supabase.from('sessions').update({ status: 'ended' }).eq('id', id),
        supabase.from('session_locations').delete().eq('session_id', id),
      ]);

      if (sessionErr) {
        console.error('[sessions/end] error:', sessionErr);
        res.status(500).json({ error: 'Failed to end session' });
        return;
      }

      if (locationErr) {
        // Non-fatal — log but continue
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
