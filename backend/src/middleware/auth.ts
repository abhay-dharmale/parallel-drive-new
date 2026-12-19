import { Request, Response, NextFunction } from 'express';
import supabase from '../services/supabaseClient';
import { authFailureStatus } from '../lib/asyncRoutes';










// Extend Express Request to carry verified userId
declare global {
  namespace Express {
    interface Request {
      userId?: string;
    }
  }
}

export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Missing or malformed Authorization header' });
    return;
  }

  const token = authHeader.replace('Bearer ', '').trim();

  try {
    const {
      data: { user },
      error,
    } = await supabase.auth.getUser(token);

    if (error || !user) {
      if (error && authFailureStatus(error) === 503) {
        // Auth server unreachable/timed out: transient, not a bad token.
        res.status(503).json({ error: 'Auth verification unavailable', code: 'AUTH_UNAVAILABLE' });
        return;
      }
      res.status(401).json({ error: 'Invalid or expired token' });
      return;
    }

    req.userId = user.id;
    next();
  } catch (err) {
    console.error('[auth] token verification failed:', (err as Error).message);
    res.status(503).json({ error: 'Auth verification unavailable', code: 'AUTH_UNAVAILABLE' });
  }
}
