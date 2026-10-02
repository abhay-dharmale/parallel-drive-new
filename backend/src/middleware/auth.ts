import { Request, Response, NextFunction } from 'express';
import { createClient } from '@supabase/supabase-js';

// Use service key to verify tokens without RLS restrictions
const supabaseUrl = process.env.SUPABASE_URL || 'https://placeholder.supabase.co';
const supabaseKey =
  process.env.SUPABASE_SECRET_KEY ||
  process.env.SUPABASE_SERVICE_KEY ||
  'placeholder-service-key';

const supabase = createClient(supabaseUrl, supabaseKey);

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
      res.status(401).json({ error: 'Invalid or expired token' });
      return;
    }

    req.userId = user.id;
    next();
  } catch (err) {
    console.error('[auth] token verification failed:', (err as Error).message);
    res.status(500).json({ error: 'Auth verification failed' });
  }
}
