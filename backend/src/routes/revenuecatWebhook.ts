/**
 * revenuecatWebhook.ts — RevenueCat → backend entitlement sync.
 *
 * RevenueCat POSTs purchase lifecycle events here (initial purchase,
 * renewal, cancellation, expiration, billing issue, refund...).
 * We persist the latest known Pro state per appUserID (the Supabase
 * user id, bound in the app via Purchases.logIn) so the server can
 * verify a drive host's entitlement without trusting the client.
 *
 * Security / rollout posture:
 * - Env-gated: without REVENUECAT_WEBHOOK_SECRET set, the endpoint
 *   returns 503 and does nothing. Set the same secret as the
 *   Authorization header value in the RevenueCat dashboard.
 * - Constant-time secret comparison; no secret is ever logged.
 * - Requires migration 20261219_pro_entitlements.sql applied;
 *   until then writes fail and we answer 500 so RevenueCat retries
 *   instead of silently dropping events.
 * - This records state only. Client music gates keep working via
 *   RevenueCat SDK + partner grant; switching server gates to this
 *   table is a deliberate follow-up once events are flowing.
 */

import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { supabase } from '../services/supabaseClient';

const router = Router();

const PRO_ENTITLEMENT_ID = 'pro';

// Event types that end access immediately or at period end. We store
// expires_at_ms and let readers compare against now, so CANCELLATION
// (auto-renew off, access until period end) needs no special case.
const REVOKING_EVENTS = new Set(['EXPIRATION', 'REFUND', 'SUBSCRIPTION_PAUSED']);

interface RevenueCatEvent {
  type?: string;
  app_user_id?: string;
  entitlement_ids?: string[] | null;
  entitlement_id?: string | null;
  expiration_at_ms?: number | null;
  product_id?: string | null;
  period_type?: string | null;
  environment?: string | null;
}

function secretMatches(header: string | undefined, secret: string): boolean {
  if (!header) return false;
  const a = Buffer.from(header);
  const b = Buffer.from(secret);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

router.post('/revenuecat-webhook', async (req: Request, res: Response) => {
  const secret = process.env.REVENUECAT_WEBHOOK_SECRET;
  if (!secret) {
    return res.status(503).json({ error: 'Webhook not configured' });
  }
  if (!secretMatches(req.header('authorization'), secret)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const event = (req.body?.event ?? {}) as RevenueCatEvent;
  const appUserId = event.app_user_id;
  if (!appUserId || typeof appUserId !== 'string') {
    // TEST events and malformed payloads: acknowledge so RevenueCat
    // stops retrying, record nothing.
    return res.json({ ok: true, ignored: true });
  }

  const entitlementIds = event.entitlement_ids ?? (event.entitlement_id ? [event.entitlement_id] : []);
  const touchesPro = entitlementIds.length === 0 || entitlementIds.includes(PRO_ENTITLEMENT_ID);
  if (!touchesPro) {
    return res.json({ ok: true, ignored: true });
  }

  const type = event.type ?? 'UNKNOWN';
  const expiresAtMs =
    typeof event.expiration_at_ms === 'number' ? event.expiration_at_ms : null;
  const isPro =
    !REVOKING_EVENTS.has(type) &&
    (expiresAtMs === null || expiresAtMs > Date.now());

  const { error } = await supabase.from('pro_entitlements').upsert(
    {
      user_id: appUserId,
      is_pro: isPro,
      expires_at_ms: expiresAtMs,
      product_id: event.product_id ?? null,
      period_type: event.period_type ?? null,
      last_event_type: type,
      environment: event.environment ?? null,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'user_id' }
  );

  if (error) {
    // e.g. migration not applied yet: 500 makes RevenueCat retry.
    console.error('[revenuecat-webhook] upsert failed:', error.message);
    return res.status(500).json({ error: 'Entitlement store unavailable' });
  }
  return res.json({ ok: true });
});

export default router;
