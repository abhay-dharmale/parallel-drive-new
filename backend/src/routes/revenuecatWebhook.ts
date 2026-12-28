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
 *   cannot revoke a renewal. Same-timestamp replays dedup on event
 *   id (migration 20261222).
 * - R3-2 hardening: future-dated event timestamps are clamped to
 *   now+5min (cannot poison the monotonic guard), null expiry never
 *   grants (no lifetime product), TRANSFER revokes the old
 *   appUserID and carries the entitlement to the new one.
 * - This table is now read by the grant endpoint + music gates
 *   (services/proAccess.ts, audit R3-1).
 */

import { Router, Request, Response } from 'express';
import { withAsyncErrors } from '../lib/asyncRoutes';
import crypto from 'crypto';
import { supabase } from '../services/supabaseClient';
import { webhookLimiter } from '../middleware/rateLimit';
import {
  clampEventAtMs,
  isKnownEntitlementEvent,
  mapEntitlementEvent,
  rowIsPro,
  transferUserIds,
} from '../lib/proEntitlement';

// Async handler failures reach the global error handler (lib/asyncRoutes).
const router = withAsyncErrors(Router());

const PRO_ENTITLEMENT_ID = 'pro';
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Event classification lives in lib/proEntitlement.ts (shared with
// the readers, unit-tested). Everything not known there (TEST,
// SUBSCRIBER_ALIAS, unknown future types) is acknowledged and
// ignored — never grants.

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
  transferred_from?: string[] | null;
  transferred_to?: string[] | null;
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
    if (!isKnownEntitlementEvent(type)) {
      return res.json({ ok: true, ignored: true });
    }

    // Sandbox purchases must never grant Pro in production.
    if (
      event.environment === 'SANDBOX' &&
      process.env.NODE_ENV === 'production'
    ) {
      return res.json({ ok: true, ignored: true });
    }

    const entitlementIds =
      event.entitlement_ids ??
      (event.entitlement_id ? [event.entitlement_id] : []);
    // Transfer events carry no entitlement list; we only hold `pro`.
    const listed = event.entitlement_ids != null || Boolean(event.entitlement_id);
    if (
      (type !== 'TRANSFER' || listed) &&
      (!Array.isArray(entitlementIds) || !entitlementIds.includes(PRO_ENTITLEMENT_ID))
    ) {
      return res.json({ ok: true, ignored: true });
    }

    const now = Date.now();
    const eventId = shortText(event.id);
    const apply = async (
      userId: string,
      isPro: boolean,
      expiresAtMs: number | null,
      eventAtMs: number
    ): Promise<boolean> => {
      const { error } = await supabase.rpc('apply_pro_entitlement', {
        p_user_id: userId,
        p_is_pro: isPro,
        p_expires_at_ms: expiresAtMs,
        p_product_id: shortText(event.product_id),
        p_period_type: shortText(event.period_type, 32),
        p_last_event_type: type,
        p_environment: shortText(event.environment, 32),
        p_event_at_ms: eventAtMs,
        p_event_id: eventId,
      });
      if (error) {
        console.error('[revenuecat-webhook] apply failed:', error.message);
        return false;
      }
      return true;
    };

    if (type === 'TRANSFER') {
      // Entitlement moved between appUserIDs (restore on a new
      // identity). Each destination gets the Play access the source
      // really has: never its Razorpay days, never a null-expiry
      // grant. Destinations first, so a failure half way still finds
      // the source on RevenueCat's retry.
      const fromIds = transferUserIds(event.transferred_from);
      const toIds = transferUserIds(event.transferred_to).filter(
        (id) => !fromIds.includes(id)
      );
      if (fromIds.length === 0 && toIds.length === 0) {
        return res.json({ ok: true, ignored: true });
      }
      const eventAtMs = clampEventAtMs(event.event_timestamp_ms, now);
      let carriedExpiry: number | null = null;
      for (const fromId of fromIds) {
        const { data, error } = await supabase
          .from('pro_rail_state')
          .select('rc_expires_at_ms')
          .eq('user_id', fromId)
          .maybeSingle();
        if (error) {
          console.error('[revenuecat-webhook] transfer read failed:', error.message);
          return res.status(500).json({ error: 'Entitlement store unavailable' });
        }
        const expiry = (data?.rc_expires_at_ms as number | null | undefined) ?? null;
        if (carriedExpiry === null && rowIsPro({ is_pro: true, expires_at_ms: expiry }, now)) {
          carriedExpiry = expiry;
        }
      }
      const statedExpiry =
        typeof event.expiration_at_ms === 'number' &&
        Number.isFinite(event.expiration_at_ms) &&
        event.expiration_at_ms > now
          ? event.expiration_at_ms
          : null;
      const grantExpiry = statedExpiry ?? carriedExpiry;
      for (const toId of toIds) {
        const ok = await apply(
          toId,
          grantExpiry !== null,
          grantExpiry,
          eventAtMs
        );
        if (!ok) {
          return res.status(500).json({ error: 'Entitlement store unavailable' });
        }
      }
      for (const fromId of fromIds) {
        if (!(await apply(fromId, false, null, eventAtMs))) {
          return res.status(500).json({ error: 'Entitlement store unavailable' });
        }
      }
      return res.json({ ok: true });
    }

    const appUserId = event.app_user_id;
    if (typeof appUserId !== 'string' || !UUID_RE.test(appUserId)) {
      // Anonymous RC ids / malformed: cannot map to a host. Ignore.
      return res.json({ ok: true, ignored: true });
    }

    const mapped = mapEntitlementEvent(
      type,
      event.expiration_at_ms,
      event.event_timestamp_ms,
      now
    );
    if (!mapped) {
      return res.json({ ok: true, ignored: true });
    }

    const ok = await apply(
      appUserId.trim().toLowerCase(),
      mapped.isPro,
      mapped.expiresAtMs,
      mapped.eventAtMs
    );
    if (!ok) {
      // e.g. migration not applied yet: 500 makes RevenueCat retry.
      return res.status(500).json({ error: 'Entitlement store unavailable' });
    }
    return res.json({ ok: true });
  }
);

export default router;
