import rateLimit from 'express-rate-limit';

// 20 search requests per minute per IP
export const searchLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many search requests. Please wait a moment.' },
  keyGenerator: (req) => req.ip ?? 'unknown',
});

// 10 play requests per minute per IP (yt-dlp is heavy)
export const playLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many play requests. Please wait a moment.' },
  keyGenerator: (req) => req.ip ?? 'unknown',
});

// 30 session API requests per minute per IP
export const sessionLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please slow down.' },
  keyGenerator: (req) => req.ip ?? 'unknown',
});
