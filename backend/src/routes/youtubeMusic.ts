import { Router, Request, Response } from 'express';
import { searchSongs, getAudioUrl, getVideoInfo } from '../services/youtubeMusicService';
import { searchLimiter, playLimiter } from '../middleware/rateLimit';
import { requireAuth } from '../middleware/auth';

const router = Router();

// ─── GET /api/music/search?q=query ───────────────────────────────────────────
router.get(
  '/search',
  searchLimiter,
  requireAuth,
  async (req: Request, res: Response): Promise<void> => {
    const query = typeof req.query.q === 'string' ? req.query.q : undefined;

    if (!query || query.trim().length < 2) {
      res.json([]);
      return;
    }

    try {
      const results = await searchSongs(query.trim());
      res.json(results);
    } catch (err) {
      console.error('[music/search] error:', (err as Error).message);
      res.status(500).json({ error: 'Search failed. Please try again.' });
    }
  }
);

// ─── GET /api/music/play/:videoId ─────────────────────────────────────────────
router.get(
  '/play/:videoId',
  playLimiter,
  requireAuth,
  async (req: Request, res: Response): Promise<void> => {
    const { videoId } = req.params;

    if (!videoId || typeof videoId !== 'string' || !/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
      res.status(400).json({ error: 'Invalid video ID' });
      return;
    }

    try {
      // Fetch info and audio URL in parallel for speed
      const id = videoId as string;
      const [info, audioUrl] = await Promise.all([
        getVideoInfo(id),
        getAudioUrl(id),
      ]);

      res.json({ ...info, audioUrl });
    } catch (err) {
      const message = (err as Error).message;
      console.error('[music/play] error:', message);

      if (message.includes('timeout') || message.includes('ETIMEDOUT')) {
        res.status(504).json({ error: 'Audio extraction timed out. Please retry.' });
      } else {
        res.status(500).json({ error: 'Could not load audio. Try another song.' });
      }
    }
  }
);

export default router;
