import rateLimit from 'express-rate-limit';

// 60 search requests per minute per authenticated user (or IP fallback)
export const searchLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many search requests. Please wait a moment.' },
  keyGenerator: (req) => req.userId || req.ip || 'unknown',
});

// 60 play/stream resolution requests per minute per user (prevents IP NAT bottleneck on shared Wi-Fi)
export const playLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many play requests. Please wait a moment.' },
  keyGenerator: (req) => req.userId || req.ip || 'unknown',
});

// 60 session API requests per minute
export const sessionLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please slow down.' },
  keyGenerator: (req) => req.userId || req.ip || 'unknown',
});
