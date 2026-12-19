/**
 * revenuecatWebhook.ts — RevenueCat → backend entitlement sync.
 *
 * RevenueCat POSTs purchase lifecycle events here (initial purchase,
 * renewal, cancellation, expiration, billing issue, refund...).
 * We persist the latest known Pro state per appUserID (the Supabase
 * user id, bound in the app via Purchases.logIn) so the server can
 * verify a drive host's entitlement without trusting the client.
 *
 * Security posture (audited PR #43):
 * - Env-gated: without REVENUECAT_WEBHOOK_SECRET, 503, does nothing.
 * - Constant-time secret comparison (hashed, fixed length); the
 *   secret is never logged. Rate-limited per IP before auth so the
 *   endpoint cannot be flooded (it sits before authPreLimiter).
 * - Strict payload validation: known event types only, app_user_id
 *   must be a Supabase UUID, entitlement must name `pro`, expiry
 *   must be sane. SANDBOX events never grant in production.
 * - Replay / out-of-order guard: events carry event_timestamp_ms;
 *   the apply_pro_entitlement RPC only writes when the event is at
 *   least as new as the last applied one, so a replayed purchase
 *   cannot resurrect Pro after a refund, and a delayed expiration
 *   cannot revoke a renewal.
 * - Records state only; switching server music gates to this table
 *   is a deliberate follow-up once events are flowing.
 */

import { Router, Request, Response } from 'express';
import { withAsyncErrors } from '../lib/asyncRoutes';
import crypto from 'crypto';
import { supabase } from '../services/supabaseClient';
import { webhookLimiter } from '../middleware/rateLimit';

// Async handler failures reach the global error handler (lib/asyncRoutes).
const router = withAsyncErrors(Router());

const PRO_ENTITLEMENT_ID = 'pro';
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_EXPIRY_AHEAD_MS = 2 * 366 * 24 * 60 * 60 * 1000;

// Events that grant/extend access (expiry still compared to now).
const GRANTING_EVENTS = new Set([
  'INITIAL_PURCHASE',
  'RENEWAL',
  'NON_RENEWING_PURCHASE',
  'PRODUCT_CHANGE',
  'SUBSCRIPTION_EXTENDED',
  'TEMPORARY_ENTITLEMENT_GRANT',
  'UNCANCELLATION',
]);
// Access continues until expires_at_ms (auto-renew off / billing
// grace / pause at period end): record expiry, readers compare.
const NEUTRAL_EVENTS = new Set([
  'CANCELLATION',
  'BILLING_ISSUE',
  'SUBSCRIPTION_PAUSED',
]);
// Access ends now regardless of stated expiry.
const REVOKING_EVENTS = new Set(['EXPIRATION', 'REFUND']);
// Everything else (TEST, TRANSFER, SUBSCRIBER_ALIAS, unknown future
// types) is acknowledged and ignored — never grants.

interface RevenueCatEvent {
  id?: string;
  type?: string;
  app_user_id?: string;
  entitlement_ids?: string[] | null;
  entitlement_id?: string | null;
  expiration_at_ms?: number | null;
  event_timestamp_ms?: number | null;
  product_id?: string | null;
  period_type?: string | null;
  environment?: string | null;
}

function secretMatches(header: string | undefined, secret: string): boolean {
  if (!header || !secret) return false;
  // Hash both sides: fixed-length compare, no length leak.
  // Accept both exact raw secret and "Bearer <secret>" when the configured
  // secret doesn't already include the "Bearer " prefix.
  const h = crypto.createHash('sha256').update(header.trim()).digest();
  const direct = crypto.createHash('sha256').update(secret).digest();
  if (crypto.timingSafeEqual(h, direct)) return true;
  if (!secret.startsWith('Bearer ')) {
    const bearer = crypto.createHash('sha256').update(`Bearer ${secret}`).digest();
    return crypto.timingSafeEqual(h, bearer);
  }
  return false;
}

function shortText(value: unknown, max = 128): string | null {
  return typeof value === 'string' && value.length > 0
    ? value.slice(0, max)
    : null;
}

router.post(
  '/revenuecat-webhook',
  webhookLimiter,
  async (req: Request, res: Response) => {
    const secret = process.env.REVENUECAT_WEBHOOK_SECRET;
    if (!secret) {
      return res.status(503).json({ error: 'Webhook not configured' });
    }
    if (!secretMatches(req.header('authorization'), secret)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const event = (req.body?.event ?? {}) as RevenueCatEvent;
    const type = typeof event.type === 'string' ? event.type : '';
    const known =
      GRANTING_EVENTS.has(type) ||
      NEUTRAL_EVENTS.has(type) ||
      REVOKING_EVENTS.has(type);
    if (!known) {
      return res.json({ ok: true, ignored: true });
    }

    // Sandbox purchases must never grant Pro in production.
    if (
      event.environment === 'SANDBOX' &&
      process.env.NODE_ENV === 'production'
    ) {
      return res.json({ ok: true, ignored: true });
    }

    const appUserId = event.app_user_id;
    if (typeof appUserId !== 'string' || !UUID_RE.test(appUserId)) {
      // Anonymous RC ids / malformed: cannot map to a host. Ignore.
      return res.json({ ok: true, ignored: true });
    }

    const entitlementIds =
      event.entitlement_ids ??
      (event.entitlement_id ? [event.entitlement_id] : []);
    if (
      !Array.isArray(entitlementIds) ||
      !entitlementIds.includes(PRO_ENTITLEMENT_ID)
    ) {
      return res.json({ ok: true, ignored: true });
    }

    const now = Date.now();
    const expiresAtMs =
      typeof event.expiration_at_ms === 'number' &&
      Number.isFinite(event.expiration_at_ms)
        ? event.expiration_at_ms
        : null;
    if (expiresAtMs !== null && expiresAtMs > now + MAX_EXPIRY_AHEAD_MS) {
      return res.json({ ok: true, ignored: true });
    }
    const eventAtMs =
      typeof event.event_timestamp_ms === 'number' &&
      Number.isFinite(event.event_timestamp_ms)
        ? event.event_timestamp_ms
        : now;

    const isPro =
      !REVOKING_EVENTS.has(type) &&
      (expiresAtMs === null || expiresAtMs > now);

    const normalizedUserId = appUserId.trim().toLowerCase();

    const { error } = await supabase.rpc('apply_pro_entitlement', {
      p_user_id: normalizedUserId,
      p_is_pro: isPro,
      p_expires_at_ms: expiresAtMs,
      p_product_id: shortText(event.product_id),
      p_period_type: shortText(event.period_type, 32),
      p_last_event_type: type,
      p_environment: shortText(event.environment, 32),
      p_event_at_ms: eventAtMs,
      p_event_id: shortText(event.id),
    });

    if (error) {
      // e.g. migration not applied yet: 500 makes RevenueCat retry.
      console.error('[revenuecat-webhook] apply failed:', error.message);
      return res.status(500).json({ error: 'Entitlement store unavailable' });
    }
    return res.json({ ok: true });
  }
);

export default router;
