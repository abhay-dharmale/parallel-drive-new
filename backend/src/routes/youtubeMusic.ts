import { Router, Request, Response } from 'express';
import { searchSongs, getAudioUrl, getTrackInfo, getTrendingTracks } from '../services/youtubeMusicService';
import { searchYouTube, getTrendingYouTube } from '../services/youtubeSearchService';
import { searchLimiter, playLimiter } from '../middleware/rateLimit';
import { requireAuth } from '../middleware/auth';

const router = Router();

// Real per-source charts for the music tabs' default content.
// Spotify trending is served client-side with the user's own token
// (the backend holds no Spotify credentials), so it is rejected here.
router.get(
  '/trending',
  requireAuth,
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
  searchLimiter,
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
  playLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const startTime = Date.now();
    const trackId = typeof req.params.trackId === 'string' ? req.params.trackId : undefined;
    const forceRefresh = req.query.forceRefresh === 'true';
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
