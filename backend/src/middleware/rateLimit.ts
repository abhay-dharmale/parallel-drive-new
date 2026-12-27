import rateLimit from 'express-rate-limit';
import type { Request } from 'express';
import {
  RAZORPAY_CHECKOUT_RATE,
  RAZORPAY_ORDER_RATE,
  RAZORPAY_STATUS_RATE,
} from '../lib/razorpay';
import {
  JOIN_ATTEMPTS_PER_MINUTE,
  SESSION_ACTION_RATE,
  SESSION_SAFETY_RATE,
  countsAgainstSession,
  sessionActionKey,
  sessionSafetyKey,
} from '../lib/sessionRateLimit';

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

// 20 search requests per minute per authenticated user (or IP
// fallback). Tightened from 60 (audit R2-3): a human searching for
// songs types a handful of queries a minute; 60/min existed only as
// quota-burn headroom.
export const searchLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many search requests. Please wait a moment.', code: 'RATE_LIMITED' },
  keyGenerator: (req) => req.userId || req.ip || 'unknown',
});

// 60 play/stream resolution requests per minute per user (prevents IP NAT bottleneck on shared Wi-Fi)
export const playLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many play requests. Please wait a moment.', code: 'RATE_LIMITED' },
  keyGenerator: (req) => req.userId || req.ip || 'unknown',
});

// Session-join attempts, capped per IP. The per-user sessionLimiter
// alone cannot slow session-code guessing: anonymous accounts are free
// to mint, so an attacker rotating accounts would reset their budget
// every time. 30 attempts/min/IP (raised from 15 for 5-device groups:
// four joiners behind one Wi-Fi NAT plus retries must fit) is still
// far below brute force against a ~1-billion-code space, and the
// code can now be locked/rotated by the host. Legitimate joins are
// unaffected.
export const joinLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: JOIN_ATTEMPTS_PER_MINUTE,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many join attempts. Please wait a moment.', code: 'RATE_LIMITED' },
  keyGenerator: (req) => ipKey(req),
});

// IP pre-limiter that runs BEFORE auth token verification (audit
// Low: garbage Bearer tokens cost a Supabase getUser round-trip
// each, unbounded). 300/min/IP is far above a real drive's request
// rate (heartbeat 3/min + music + session calls, even several
// drivers behind one NAT) and bounds token-verification abuse.
export const authPreLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please slow down.', code: 'RATE_LIMITED' },
  keyGenerator: (req) => ipKey(req),
});

// Session creation, capped per IP (audit Low: anonymous accounts are
// free to mint, so per-user limits alone cannot bound creation).
export const createLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many drive creations. Please wait a moment.', code: 'RATE_LIMITED' },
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

// Per-SESSION bucket for mutating group actions (destination,
// route proposals, music-state, decision). The whole roster shares one budget so shared
// state cannot be churned by five clients acting together or a
// modified client rotating accounts. Heartbeat/reads are not
// mounted here. Constants/key in lib/sessionRateLimit.ts.
export const sessionActionLimiter = rateLimit({
  windowMs: SESSION_ACTION_RATE.windowMs,
  max: SESSION_ACTION_RATE.max,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests for this drive. Please slow down.', code: 'RATE_LIMITED' },
  keyGenerator: (req) =>
    sessionActionKey({ sessionId: req.params?.id, userId: req.userId, ip: req.ip }),
  // This runs before the membership check, so an outsider who knows
  // the session id must not be able to drain the group's budget.
  skipFailedRequests: true,
  requestWasSuccessful: (_req, res) => countsAgainstSession(res.statusCode),
});

// Leave / end / join lock / code rotate: the ways out of a drive and
// the host's defences. Own bucket per member, never shared.
export const sessionSafetyLimiter = rateLimit({
  windowMs: SESSION_SAFETY_RATE.windowMs,
  max: SESSION_SAFETY_RATE.max,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests for this drive. Please slow down.', code: 'RATE_LIMITED' },
  keyGenerator: (req) =>
    sessionSafetyKey({ sessionId: req.params?.id, userId: req.userId, ip: req.ip }),
});

// YouTube search specifically: each uncached query costs 100 units
// of a ~10k/day project quota. 6/min/user (PR #35, was 10) on top of
// the per-user daily cap + global budget guard in
// youtubeSearchService and the per-IP limiter below. A human typing
// song names (debounced, cache-first) never reaches 6 uncached
// searches a minute.
export const youtubeSearchLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 6,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many YouTube searches. Please wait a moment.', code: 'RATE_LIMITED' },
  keyGenerator: (req) => req.userId || req.ip || 'unknown',
});

// ─── Music browsing limiters (PR #35) ────────────────────────────
// Browsing (trending/search) no longer requires a paired drive, so
// quota protection is layered here + in the services (shared cache,
// singleflight, per-user daily cap, global budget). Per-IP limiters
// matter because anonymous accounts are free to mint: per-user
// budgets alone reset with every new account.

export const trendingLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many trending requests. Please wait a moment.', code: 'RATE_LIMITED' },
  keyGenerator: (req) => req.userId || req.ip || 'unknown',
});

export const trendingIpLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many trending requests. Please wait a moment.', code: 'RATE_LIMITED' },
  keyGenerator: (req) => ipKey(req),
});

export const youtubeSearchIpLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many YouTube searches. Please wait a moment.', code: 'RATE_LIMITED' },
  keyGenerator: (req) => ipKey(req),
});

export const playIpLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 180,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many play requests. Please wait a moment.', code: 'RATE_LIMITED' },
  keyGenerator: (req) => ipKey(req),
});

// RevenueCat webhook: server-to-server, sits before auth. 120/min/IP
// is far above real RTDN burst rates for our scale and bounds flood
// cost on the unauthenticated endpoint.
export const webhookLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please slow down.', code: 'RATE_LIMITED' },
  keyGenerator: (req) => ipKey(req),
});

// ─── Razorpay Pro (web checkout) ─────────────────────────────────
// Order creation: 10/min per authenticated user — a human taps a
// plan a handful of times; beyond that is order-spam/abuse. Budgets
// pinned in lib/razorpay.ts (unit-tested).

export const razorpayOrderLimiter = rateLimit({
  windowMs: RAZORPAY_ORDER_RATE.windowMs,
  max: RAZORPAY_ORDER_RATE.max,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many payment attempts. Please wait a moment.', code: 'RATE_LIMITED' },
  keyGenerator: (req) => req.userId || req.ip || 'unknown',
});

// Status polling after checkout: app polls ~every 2s for up to 30s.
export const razorpayStatusLimiter = rateLimit({
  windowMs: RAZORPAY_STATUS_RATE.windowMs,
  max: RAZORPAY_STATUS_RATE.max,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please slow down.', code: 'RATE_LIMITED' },
  keyGenerator: (req) => req.userId || req.ip || 'unknown',
});

// Razorpay webhook: its own bucket, so RevenueCat deliveries (or a
// flood against that endpoint from a shared egress IP) never consume
// the budget Razorpay's retries need. Same 120/min/IP shape.
export const razorpayWebhookLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please slow down.', code: 'RATE_LIMITED' },
  keyGenerator: (req) => ipKey(req),
});

// Hosted checkout page: unauthenticated (order id is the capability),
// capped per IP.
export const razorpayCheckoutLimiter = rateLimit({
  windowMs: RAZORPAY_CHECKOUT_RATE.windowMs,
  max: RAZORPAY_CHECKOUT_RATE.max,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please slow down.', code: 'RATE_LIMITED' },
  keyGenerator: (req) => ipKey(req),
});
