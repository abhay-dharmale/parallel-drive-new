import { Router, Request, Response, NextFunction } from 'express';
import { supabase } from '../services/supabaseClient';
import { searchSongs, getAudioUrl, getTrackInfo, getTrendingTracks } from '../services/youtubeMusicService';
import { searchYouTube, getTrendingYouTube } from '../services/youtubeSearchService';
import { searchLimiter, playLimiter, youtubeSearchLimiter } from '../middleware/rateLimit';
import { requireAuth } from '../middleware/auth';

const router = Router();

// Entitlement gate (audit Low, tightened R2-3): the music proxy
// spends upstream quota, so it serves only users in an ACTIVE,
// PAIRED drive. A self-created waiting session must not satisfy
// the gate — anonymous accounts are free to mint, so "waiting"
// made the YouTube quota burnable by anyone (~6,000 units/min).
// There is no server-side Pro entitlement store yet; active paired
// membership is the entitlement the backend can verify. Positive
// results cache for 30s per user so searches do not each cost a
// DB read; the cache is size-bounded.
const entitlementCache = new Map<string, number>();
const ENTITLEMENT_CACHE_MAX = 1000;

async function requireLiveDrive(req: Request, res: Response, next: NextFunction): Promise<void> {
  const userId = (req as any).userId as string | undefined;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const cachedUntil = entitlementCache.get(userId) ?? 0;
  if (cachedUntil > Date.now()) {
    next();
    return;
  }
  try {
    const { data } = await supabase
      .from('sessions')
      .select('id, partner_id, lease_expires_at, max_expires_at, scheduled_end_at')
      .or(`creator_id.eq.${userId},partner_id.eq.${userId}`)
      .eq('status', 'active')
      .not('partner_id', 'is', null)
      .limit(5);
    const now = Date.now();
    const live = (data ?? []).some((row: any) => {
      const expired = (ts: string | null | undefined): boolean =>
        !!ts && Date.parse(ts) <= now;
      return (
        !expired(row.lease_expires_at) &&
        !expired(row.max_expires_at) &&
        !expired(row.scheduled_end_at)
      );
    });
    if (live) {
      if (entitlementCache.size >= ENTITLEMENT_CACHE_MAX) {
        const oldest = entitlementCache.keys().next().value;
        if (oldest) entitlementCache.delete(oldest);
      }
      entitlementCache.set(userId, Date.now() + 30_000);
      next();
      return;
    }
  } catch {
    // Fail closed below.
  }
  res.status(403).json({
    error: 'Music is available during a drive.',
    code: 'NO_LIVE_DRIVE',
  });
}

// YouTube searches cost 100 quota units each when uncached; apply
// the tighter per-user limiter only to that source (R2-3).
function youtubeSearchGate(req: Request, res: Response, next: NextFunction): void {
  if (req.query.source === 'youtube') {
    youtubeSearchLimiter(req, res, next);
    return;
  }
  next();
}

// forceRefresh bypasses the audio-URL cache and spends an upstream
// resolution; cap it per user (audit Low). Over-quota requests are
// served the cached URL instead of erroring — quota protected,
// playback unaffected.
const forceRefreshLog = new Map<string, number[]>();

function forceRefreshAllowed(userId: string): boolean {
  const now = Date.now();
  const recent = (forceRefreshLog.get(userId) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= 5) {
    forceRefreshLog.set(userId, recent);
    return false;
  }
  recent.push(now);
  forceRefreshLog.set(userId, recent);
  return true;
}

// Real per-source charts for the music tabs' default content.
// Spotify trending is served client-side with the user's own token
// (the backend holds no Spotify credentials), so it is rejected here.
router.get(
  '/trending',
  requireAuth,
  requireLiveDrive,
  searchLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const source = typeof req.query.source === 'string' ? req.query.source : 'audius';

    try {
      if (source === 'audius') {
        res.json(await getTrendingTracks());
      } else if (source === 'youtube') {
        res.json(await getTrendingYouTube());
      } else {
        // Generic message: the caller-supplied source is never echoed
        // back into the response.
        res.status(400).json({ error: 'Trending is not available for that source' });
      }
    } catch (err) {
      console.error(`[music/trending] [source=${source}]`, (err as Error).message);
      const message = (err as Error).message;
      const status = message.includes('timed out') ? 504 : 502;
      res.status(status).json({ error: 'Trending is temporarily unavailable. Please try again.' });
    }
  }
);

router.get(
  '/search',
  requireAuth,
  requireLiveDrive,
  searchLimiter,
  youtubeSearchGate,
  async (req: Request, res: Response): Promise<void> => {
    // Cap the query before it reaches the upstream search APIs: a
    // multi-KB "song name" is abuse, not a search, and it used to be
    // forwarded verbatim. 200 chars covers every real title + artist.
    const query = typeof req.query.q === 'string' ? req.query.q.slice(0, 200) : undefined;
    const source = typeof req.query.source === 'string' ? req.query.source : 'audius';

    if (source !== 'audius' && source !== 'youtube') {
      res.status(400).json({ error: 'Unsupported music source' });
      return;
    }

    if (!query || query.trim().length < 2) {
      res.json([]);
      return;
    }

    try {
      if (source === 'youtube') {
        const results = await searchYouTube(query.trim());
        res.json(results);
      } else {
        res.json(await searchSongs(query.trim()));
      }
    } catch (err) {
      console.error(`[music/search] [source=${source}]`, (err as Error).message);
      const message = (err as Error).message;
      const status = message.includes('timed out') ? 504 : 502;
      res.status(status).json({ error: 'Music search is temporarily unavailable. Please try again.' });
    }
  }
);

router.get(
  '/play/:trackId',
  requireAuth,
  requireLiveDrive,
  playLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const startTime = Date.now();
    const trackId = typeof req.params.trackId === 'string' ? req.params.trackId : undefined;
    const forceRefresh =
      req.query.forceRefresh === 'true' && forceRefreshAllowed(req.userId as string);
    const correlationId = (req.headers['x-correlation-id'] as string) || `m-${Date.now()}`;

    if (!trackId || !/^[a-zA-Z0-9_-]{3,64}$/.test(trackId)) {
      res.status(400).json({ error: 'Invalid track ID' });
      return;
    }

    try {
      const audioUrlPromise = getAudioUrl(trackId, forceRefresh);
      const trackInfoPromise = getTrackInfo(trackId).catch((err) => {
        console.warn(`[music/play] non-critical track info fetch skipped:`, (err as Error).message);
        return {
          id: trackId,
          title: 'Selected Track',
          artist: 'Artist',
          thumbnail: '',
          duration: 0,
          source: 'audius' as const,
        };
      });

      const [audioUrl, info] = await Promise.all([audioUrlPromise, trackInfoPromise]);
      const elapsed = Date.now() - startTime;
      console.log(`[music/play] req=${correlationId} track=${trackId} user=${req.userId} elapsed=${elapsed}ms status=200 forceRefresh=${forceRefresh}`);
      res.json({ ...info, audioUrl });
    } catch (err) {
      const message = (err as Error).message;
      const elapsed = Date.now() - startTime;
      const status = message.includes('timed out') ? 504 : 502;
      console.error(`[music/play] req=${correlationId} track=${trackId} user=${req.userId} elapsed=${elapsed}ms status=${status} error=${message}`);
      res.status(status).json({
        error: 'This track could not be loaded. Try another song.',
        code: status === 504 ? 'GATEWAY_TIMEOUT' : 'UPSTREAM_UNAVAILABLE',
      });
    }
  }
);

export default router;
