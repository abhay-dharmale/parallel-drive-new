import { Router, Request, Response } from 'express';
import { searchSongs, getAudioUrl, getTrackInfo } from '../services/youtubeMusicService';
import { searchLimiter, playLimiter } from '../middleware/rateLimit';
import { requireAuth } from '../middleware/auth';

const router = Router();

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
      res.json(await searchSongs(query.trim()));
    } catch (err) {
      console.error('[music/search]', (err as Error).message);
      const message = (err as Error).message;
      const status = message.includes('timed out') ? 504 : 502;
      res.status(status).json({ error: 'Music search is temporarily unavailable. Please try again.' });
    }
  }
);

router.get(
  '/play/:trackId',
  playLimiter,
  requireAuth,
  async (req: Request, res: Response): Promise<void> => {
    const trackId = typeof req.params.trackId === 'string' ? req.params.trackId : undefined;

    if (!trackId || !/^[a-zA-Z0-9_-]{3,64}$/.test(trackId)) {
      res.status(400).json({ error: 'Invalid track ID' });
      return;
    }

    try {
      const [info, audioUrl] = await Promise.all([
        getTrackInfo(trackId),
        getAudioUrl(trackId),
      ]);
      res.json({ ...info, audioUrl });
    } catch (err) {
      const message = (err as Error).message;
      console.error('[music/play]', message);
      res.status(message.includes('timed out') ? 504 : 502).json({
        error: 'This track could not be loaded. Try another song.',
      });
    }
  }
);

export default router;
