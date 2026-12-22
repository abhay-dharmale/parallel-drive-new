import { Router, Request, Response, NextFunction } from 'express';
import { withAsyncErrors } from '../lib/asyncRoutes';
import {
  searchSongsResult,
  getAudioUrl,
  getTrackInfo,
  getTrendingTracksResult,
} from '../services/youtubeMusicService';
import {
  searchYouTubeResult,
  getTrendingYouTubeResult,
} from '../services/youtubeSearchService';
import {
  searchLimiter,
  playLimiter,
  youtubeSearchLimiter,
  youtubeSearchIpLimiter,
  trendingLimiter,
  trendingIpLimiter,
  playIpLimiter,
} from '../middleware/rateLimit';
import { requireAuth } from '../middleware/auth';
import { userHasProAccess } from '../services/proAccess';
import {
  MusicUpstreamError,
  isMusicUpstreamError,
} from '../services/musicUpstreamError';

// Async handler failures reach the global error handler (lib/asyncRoutes).
const router = withAsyncErrors(Router());

/**
 * Music browsing entitlement (PR #35).
 *
 * Trending/search/play-resolution serve any AUTHENTICATED user —
 * solo, waiting for a partner, or paired. The previous gate
 * required an active PAIRED drive, which made YouTube trending (and
 * every cross-match search) fail with a generic banner for exactly
 * the solo/waiting sessions where a driver browses while parked.
 * Pairing still gates what it should: sync invites and
 * playback-sharing live in the session routes with partner binding;
 * browsing a shared chart is not a paired activity.
 *
 * Quota/abuse protection is layered where it actually bounds spend:
 * shared server caches with stale fallback + singleflight (services),
 * per-user daily uncached-search cap + global daily budget
 * (youtubeSearchService), and per-user + per-IP rate limiters here.
 * Anonymous accounts are free to mint, so the per-IP and global
 * layers are the load-bearing ones.
 *
 * Pro gate (audit R3-1): YouTube trending/search are Pro features.
 * Once payments are live (webhook secret configured — see
 * lib/proEntitlement.proGateEnforced) they require own Pro or a
 * live drive whose other participant is Pro, verified server-side
 * from pro_entitlements. Audius stays free for everyone; /play
 * resolves Audius streams only and stays free. Spotify is served
 * client-side with the user's own token — no backend surface to
 * gate; the client gate now uses the verified grant. Pre-launch
 * (no webhook secret) the gate is open so test-unlock builds work;
 * it fails closed the moment the secret is set.
 */

async function youtubeProGate(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  if (req.query.source !== 'youtube') {
    next();
    return;
  }
  try {
    if (await userHasProAccess(req.userId as string)) {
      next();
      return;
    }
  } catch (err) {
    console.error('[music/pro-gate]', (err as Error).message);
  }
  res.status(403).json({
    error: 'YouTube music is a Pro feature. The drive host can unlock it for both of you.',
    code: 'PRO_REQUIRED',
    retryable: false,
  });
}

// YouTube searches cost 100 quota units each when uncached; apply
// the tighter per-user + per-IP limiters only to that source.
function youtubeSearchGate(req: Request, res: Response, next: NextFunction): void {
  if (req.query.source === 'youtube') {
    youtubeSearchIpLimiter(req, res, (err?: any) => {
      if (err) return next(err);
      youtubeSearchLimiter(req, res, next);
    });
    return;
  }
  next();
}

// forceRefresh bypasses the audio-URL cache and spends an upstream
// resolution; cap it per user. Over-quota requests are served the
// cached URL instead of erroring — quota protected, playback
// unaffected.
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

/** Typed error → HTTP. Quota ≠ network ≠ auth ≠ not-configured. */
function sendMusicError(res: Response, err: unknown, what: string): void {
  if (isMusicUpstreamError(err)) {
    if (err.retryAfterMs) {
      res.setHeader('Retry-After', String(Math.ceil(err.retryAfterMs / 1000)));
    }
    res.status(err.httpStatus).json({
      error: err.message,
      code: err.code,
      retryable: err.retryable,
    });
    return;
  }
  console.error(`[music/${what}]`, (err as Error).message);
  res.status(502).json({
    error: `${what} is temporarily unavailable. Please try again.`,
    code: 'UPSTREAM_UNAVAILABLE',
    retryable: true,
  });
}

function sendList(
  res: Response,
  result: { results: unknown[]; stale: boolean },
  maxAgeSecs: number
): void {
  res.setHeader('X-Music-Cache', result.stale ? 'stale' : 'fresh');
  res.setHeader('Cache-Control', `private, max-age=${maxAgeSecs}`);
  res.json(result.results);
}

// Real per-source charts for the music tabs' default content.
// Spotify trending is served client-side with the user's own token
// (the backend holds no Spotify credentials), so it is rejected here.
router.get(
  '/trending',
  requireAuth,
  youtubeProGate,
  trendingIpLimiter,
  trendingLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const source = typeof req.query.source === 'string' ? req.query.source : 'audius';
    try {
      if (source === 'audius') {
        sendList(res, await getTrendingTracksResult(), 300);
      } else if (source === 'youtube') {
        sendList(res, await getTrendingYouTubeResult(), 300);
      } else {
        // Generic message: the caller-supplied source is never echoed
        // back into the response.
        res.status(400).json({ error: 'Trending is not available for that source' });
      }
    } catch (err) {
      console.error(`[music/trending] [source=${source}]`, (err as Error).message);
      sendMusicError(res, err, 'Trending');
    }
  }
);

router.get(
  '/search',
  requireAuth,
  youtubeProGate,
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
        sendList(res, await searchYouTubeResult(query.trim(), req.userId), 120);
      } else {
        sendList(res, await searchSongsResult(query.trim()), 120);
      }
    } catch (err) {
      console.error(`[music/search] [source=${source}]`, (err as Error).message);
      sendMusicError(res, err, 'Music search');
    }
  }
);

router.get(
  '/play/:trackId',
  requireAuth,
  playIpLimiter,
  playLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const startTime = Date.now();
    const trackId = typeof req.params.trackId === 'string' ? req.params.trackId : undefined;
    const forceRefresh =
      req.query.forceRefresh === 'true' && forceRefreshAllowed(req.userId as string);
    const correlationId = (req.headers['x-correlation-id'] as string) || `m-${Date.now()}`;

    if (!trackId || !/^[a-zA-Z0-9_-]{3,64}$/.test(trackId)) {
      res.status(400).json({ error: 'Invalid track ID', code: 'INVALID_TRACK' });
      return;
    }

    try {
      // Independent resolutions in parallel (already the case; the
      // track-info leg is non-critical and never blocks the URL).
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
      res.setHeader('Cache-Control', 'private, no-store');
      res.json({ ...info, audioUrl });
    } catch (err) {
      const elapsed = Date.now() - startTime;
      const status = isMusicUpstreamError(err) ? err.httpStatus : 502;
      console.error(`[music/play] req=${correlationId} track=${trackId} user=${req.userId} elapsed=${elapsed}ms status=${status} error=${(err as Error).message}`);
      if (err instanceof MusicUpstreamError && err.httpStatus === 400) {
        res.status(400).json({ error: 'Invalid track ID', code: 'INVALID_TRACK' });
        return;
      }
      sendMusicError(res, err, 'This track');
    }
  }
);

export default router;
