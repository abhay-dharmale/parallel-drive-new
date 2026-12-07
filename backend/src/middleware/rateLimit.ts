import rateLimit from 'express-rate-limit';
import type { Request } from 'express';

/**
 * Rate-limit key for an IP. IPv6 addresses are bucketed by their /64
 * prefix: a single user typically controls a whole /64 block, so
 * keying on the full address would let them reset their budget by
 * rotating addresses. (Same approach as express-rate-limit's own
 * ipKeyGenerator helper, which this version's types don't export.)
 */
function ipKey(req: Request): string {
  const ip = (req.ip || 'unknown').split('%')[0];
  if (ip.includes(':')) {
    return `${ip.split(':').slice(0, 4).join(':')}::/64`;
  }
  return ip;
}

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

// Session-join attempts, capped per IP. The per-user sessionLimiter
// alone cannot slow session-code guessing: anonymous accounts are free
// to mint, so an attacker rotating accounts would reset their budget
// every time. 15 attempts/min/IP is far above any human retry pattern
// (a person mistyping a code) and far below brute force against a
// ~1-billion-code space. Legitimate joins are unaffected.
export const joinLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many join attempts. Please wait a moment.', code: 'RATE_LIMITED' },
  keyGenerator: (req) => ipKey(req),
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
