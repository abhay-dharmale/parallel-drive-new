/**
 * razorpay.ts — Razorpay Pro web checkout (test mode first).
 *
 * Flow: app paywall → POST /order (authenticated, server-side price)
 * → hosted GET /checkout page (Razorpay Checkout.js) → Razorpay
 * POST /webhook (signed, raw body) grants Pro in pro_entitlements →
 * app polls GET /status. The client callback NEVER unlocks Pro;
 * only the webhook does. No payment SDK in the APK, no card data
 * ever touches this backend.
 *
 * Security posture:
 * - Secrets env-only (RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET);
 *   never logged, never returned. Key ID is public (checkout page).
 * - Order amount comes from the plan allowlist in lib/razorpay.ts;
 *   any client-sent amount is ignored. Kill switch
 *   RAZORPAY_ORDERS_ENABLED=false stops new orders (grants honoured).
 * - Webhook: HMAC-SHA256 over the raw body, timing-safe compare,
 *   rate-limited per IP, amount+plan+user binding against the order
 *   row we wrote, idempotent on payment/refund id via RPCs
 *   (migration 20261222_razorpay_payments.sql).
 * - Setting RAZORPAY_WEBHOOK_SECRET also flips the PR #47 Pro gates
 *   to enforced (lib/proEntitlement.proGateEnforced).
 */

import { Router, Request, Response } from 'express';
import { withAsyncErrors } from '../lib/asyncRoutes';
import { supabase } from '../services/supabaseClient';
import { requireAuth } from '../middleware/auth';
import {
  razorpayCheckoutLimiter,
  razorpayOrderLimiter,
  razorpayStatusLimiter,
  razorpayWebhookLimiter,
} from '../middleware/rateLimit';
import {
  DAY_MS,
  RazorpayOrderRow,
  clampRazorpayEventAtMs,
  decideCapturedPayment,
  decideRefund,
  razorpayEnvironment,
  razorpayPlan,
  razorpayReadiness,
  refundShortenMs,
  verifyRazorpayWebhookSignature,
} from '../lib/razorpay';
import { invalidateProCache, ownProStatus } from '../services/proAccess';

// Mounted BEFORE authPreLimiter (webhook + checkout page are not
// user-authenticated; each carries its own limiter).
export const razorpayPublicRouter = withAsyncErrors(Router());
// Mounted after authPreLimiter; every route requires auth.
export const razorpayRouter = withAsyncErrors(Router());

const ORDER_ID_RE = /^order_[A-Za-z0-9]+$/;
const RAZORPAY_API = 'https://api.razorpay.com/v1/orders';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ─── POST /api/payments/razorpay/order ───────────────────────────────

razorpayRouter.post(
  '/order',
  requireAuth,
  razorpayOrderLimiter,
  async (req: Request, res: Response): Promise<void> => {
    // Kill switch + key pair + webhook secret, all or nothing: a key
    // without the webhook secret would take money and never grant.
    const ready = razorpayReadiness();
    if (!ready.ok) {
      res.status(503).json(
        ready.code === 'ORDERS_DISABLED'
          ? {
              error: 'Pro payments are paused right now. Existing Pro stays active.',
              code: 'ORDERS_DISABLED',
            }
          : { error: 'Pro payments are not available yet.', code: 'PAYMENTS_NOT_CONFIGURED' }
      );
      return;
    }
    const keyId = ready.keyId;
    const keySecret = process.env.RAZORPAY_KEY_SECRET as string;
    // Plan allowlist only. A client-sent amount is never read.
    const plan = razorpayPlan((req.body as { plan?: unknown } | undefined)?.plan);
    if (!plan) {
      res.status(400).json({ error: 'Unknown Pro plan.', code: 'UNKNOWN_PLAN' });
      return;
    }
    const userId = req.userId!;

    let orderJson: { id?: unknown; amount?: unknown; currency?: unknown };
    try {
      const upstream = await fetch(RAZORPAY_API, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          amount: plan.amountPaise,
          currency: 'INR',
          receipt: `pd_${userId.replace(/-/g, '').slice(0, 12)}_${Date.now().toString(36)}`,
          payment_capture: 1,
          notes: { user_id: userId, plan: plan.planId, env: razorpayEnvironment(keyId) },
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!upstream.ok) {
        // Status only in logs — upstream bodies/headers stay out.
        console.error('[razorpay/order] upstream status:', upstream.status);
        res.status(502).json({
          error: 'Payment provider is unavailable right now. Nothing was charged — try again.',
          code: 'PROVIDER_UNAVAILABLE',
        });
        return;
      }
      orderJson = (await upstream.json()) as typeof orderJson;
    } catch (err) {
      console.error('[razorpay/order] upstream failed:', (err as Error).name);
      res.status(502).json({
        error: 'Payment provider is unavailable right now. Nothing was charged — try again.',
        code: 'PROVIDER_UNAVAILABLE',
      });
      return;
    }

    const orderId = typeof orderJson.id === 'string' ? orderJson.id : '';
    if (!ORDER_ID_RE.test(orderId) || orderJson.amount !== plan.amountPaise) {
      console.error('[razorpay/order] malformed upstream order');
      res.status(502).json({
        error: 'Payment provider is unavailable right now. Nothing was charged — try again.',
        code: 'PROVIDER_UNAVAILABLE',
      });
      return;
    }

    // Binding row first: if this write fails the app never sees the
    // order, so nobody can pay for an order the webhook would reject.
    const { error: insertError } = await supabase.from('razorpay_orders').insert({
      order_id: orderId,
      user_id: userId,
      plan: plan.planId,
      amount_paise: plan.amountPaise,
      currency: 'INR',
      status: 'created',
      environment: razorpayEnvironment(keyId),
    });
    if (insertError) {
      console.error('[razorpay/order] order row insert failed:', insertError.message);
      res.status(500).json({
        error: 'Could not start checkout. Nothing was charged — try again.',
        code: 'ORDER_STORE_UNAVAILABLE',
      });
      return;
    }

    res.setHeader('Cache-Control', 'private, no-store');
    res.json({
      orderId,
      keyId,
      plan: plan.planId,
      amountPaise: plan.amountPaise,
      currency: 'INR',
      checkoutPath: `/api/payments/razorpay/checkout?order_id=${encodeURIComponent(orderId)}`,
    });
  }
);

// ─── GET /api/payments/razorpay/status ───────────────────────────────
// Server check for polling after checkout + Restore. Optionally
// scoped to one of the caller's own orders (wrong user = 404, no
// enumeration). Never grants anything by itself.

razorpayRouter.get(
  '/status',
  requireAuth,
  razorpayStatusLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const userId = req.userId!;
    const orderId =
      typeof req.query.order_id === 'string' ? req.query.order_id : null;
    let orderStatus: string | null = null;
    if (orderId !== null) {
      if (!ORDER_ID_RE.test(orderId)) {
        res.status(400).json({ error: 'Invalid order id.', code: 'BAD_ORDER_ID' });
        return;
      }
      const { data: order, error } = await supabase
        .from('razorpay_orders')
        .select('order_id, user_id, plan, amount_paise, status, environment')
        .eq('order_id', orderId)
        .maybeSingle();
      if (error) {
        console.error('[razorpay/status] order read failed:', error.message);
        res.status(500).json({ error: 'Could not verify payment status.' });
        return;
      }
      if (!order || (order as RazorpayOrderRow).user_id !== userId) {
        res.status(404).json({ error: 'Order not found.' });
        return;
      }
      orderStatus = (order as RazorpayOrderRow).status ?? 'created';
      const { data: payments } = await supabase
        .from('razorpay_payments')
        .select('status')
        .eq('order_id', orderId)
        .order('created_at', { ascending: false })
        .limit(1);
      const paymentStatus = payments?.[0]?.status as string | undefined;
      if (paymentStatus === 'captured') orderStatus = 'paid';
      else if (paymentStatus === 'refunded') orderStatus = 'refunded';
      else if (paymentStatus === 'failed' && orderStatus === 'created') {
        orderStatus = 'failed';
      }
    }
    const own = await ownProStatus(userId);
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({
      isPro: own.isPro,
      expiresAtMs: own.expiresAtMs,
      enforced: own.enforced,
      orderStatus,
      verifiedAtMs: Date.now(),
    });
  }
);

// ─── GET /api/payments/razorpay/checkout ─────────────────────────────
// Hosted page (Checkout.js CDN). Order id is the capability; amount
// and plan come from our order row, never from query params. The
// success handler only deep-links back to the app — Pro unlocks
// when the webhook lands and the app re-checks /status.

razorpayPublicRouter.get(
  '/checkout',
  razorpayCheckoutLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const orderId = typeof req.query.order_id === 'string' ? req.query.order_id : '';
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    // Anti-clickjacking: the Pay button must never be framed by a
    // third-party page. Checkout.js opens its own frames inside this
    // page, which frame-ancestors does not restrict.
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    if (!ORDER_ID_RE.test(orderId)) {
      res.status(400).send(checkoutMessageHtml('This checkout link is not valid.'));
      return;
    }
    // Same readiness as /order: the kill switch (or a missing webhook
    // secret) also stops payment of orders created before it.
    const ready = razorpayReadiness();
    if (!ready.ok) {
      res.status(503).send(checkoutMessageHtml(
        ready.code === 'ORDERS_DISABLED'
          ? 'Pro payments are paused right now. Nothing was charged. Existing Pro stays active.'
          : 'Pro payments are not available yet. Nothing was charged.'
      ));
      return;
    }
    const keyId = ready.keyId;
    const { data: order, error } = await supabase
      .from('razorpay_orders')
      .select('order_id, user_id, plan, amount_paise, status, environment')
      .eq('order_id', orderId)
      .maybeSingle();
    if (error) {
      console.error('[razorpay/checkout] order read failed:', error.message);
      res.status(503).send(checkoutMessageHtml('Checkout is unavailable right now. Please reopen it from the app.'));
      return;
    }
    if (!order) {
      res.status(404).send(checkoutMessageHtml('This checkout link is not valid.'));
      return;
    }
    const row = order as RazorpayOrderRow;
    const plan = razorpayPlan(row.plan);
    if (!plan || row.amount_paise !== plan.amountPaise) {
      res.status(400).send(checkoutMessageHtml('This checkout link is not valid.'));
      return;
    }
    if (row.status === 'paid') {
      res.send(checkoutMessageHtml('This order is already paid. Return to the app — Pro is verified there.'));
      return;
    }
    if (row.status === 'refunded') {
      res.send(checkoutMessageHtml('This order was refunded. Start a new purchase from the app if you still want Pro.'));
      return;
    }
    // Razorpay rejects an order opened with the other key set.
    if ((row.environment ?? 'test') !== razorpayEnvironment(keyId)) {
      res.status(409).send(checkoutMessageHtml('This checkout has expired. Nothing was charged. Please start again from the app.'));
      return;
    }
    const amountInr = (plan.amountPaise / 100).toLocaleString('en-IN');
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Parallel Drive Pro — checkout</title>
<style>
  body{font-family:system-ui,-apple-system,sans-serif;margin:0;padding:32px 20px;background:#f7f5f0;color:#1c2420;text-align:center}
  .card{max-width:420px;margin:0 auto;background:#fff;border:1px solid #e3ded2;border-radius:16px;padding:28px 22px}
  h1{font-size:20px;margin:0 0 8px} p{font-size:14px;line-height:1.5;color:#4a554e}
  button,a.btn{display:block;box-sizing:border-box;text-decoration:none;font-size:16px;font-weight:700;padding:14px 22px;border:0;border-radius:12px;background:#14532d;color:#fff;width:100%}
  a{color:#14532d;font-weight:600}
</style>
</head>
<body>
<div class="card">
  <h1>Parallel Drive Pro</h1>
  <p>${escapeHtml(plan.title)} · ₹${escapeHtml(amountInr)} · one payment, no auto-renew.<br>
  One person pays, everyone in the drive rides free (up to 5 cars).</p>
  <button id="pay" type="button">Pay ₹${escapeHtml(amountInr)}</button>
  <a id="doneBtn" class="btn" style="display:none" href="paralleldrive://payment-return?status=success&amp;order_id=${escapeHtml(orderId)}">Return to Parallel Drive</a>
  <p id="note">Secure checkout by Razorpay (UPI, cards, netbanking).<br>
  After paying you will return to the app, where Pro is verified on our server.</p>
  <p><a id="returnLink" href="paralleldrive://payment-return?status=cancelled&amp;order_id=${escapeHtml(orderId)}">Cancel and return to the app</a></p>
</div>
<script src="https://checkout.razorpay.com/v1/checkout.js"></script>
<script>
  var orderId = ${JSON.stringify(orderId)};
  var payBtn = document.getElementById('pay');
  var doneBtn = document.getElementById('doneBtn');
  var noteEl = document.getElementById('note');
  var returnLink = document.getElementById('returnLink');
  function back(status) {
    var returnUrl = 'paralleldrive://payment-return?status=' + status +
      '&order_id=' + encodeURIComponent(orderId);
    returnLink.href = returnUrl;
    if (status === 'success') {
      payBtn.style.display = 'none';
      doneBtn.href = returnUrl;
      doneBtn.style.display = 'block';
      noteEl.textContent = 'Payment received — tap above to return to Parallel Drive and unlock Pro.';
      returnLink.style.display = 'none';
    } else if (status === 'failed') {
      noteEl.textContent = 'Payment did not go through. Nothing was charged.';
      payBtn.textContent = 'Try again';
      returnLink.textContent = 'Return to Parallel Drive';
    }
    // Failed: stay on page so Try again / Return are real choices;
    // auto-redirect would defeat both. Success/cancelled redirect.
    if (status !== 'failed') window.location.href = returnUrl;
  }
  var rzp = new Razorpay({
    key: ${JSON.stringify(keyId)},
    amount: ${plan.amountPaise},
    currency: 'INR',
    name: 'Parallel Drive Pro',
    description: ${JSON.stringify(plan.title)},
    order_id: orderId,
    theme: { color: '#14532d' },
    handler: function () { back('success'); },
    modal: { ondismiss: function () { back('cancelled'); } }
  });
  rzp.on('payment.failed', function () { back('failed'); });
  payBtn.addEventListener('click', function () { rzp.open(); });
  rzp.open();
</script>
</body>
</html>`);
  }
);

function checkoutMessageHtml(message: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Parallel Drive Pro</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;margin:0;padding:32px 20px;background:#f7f5f0;color:#1c2420;text-align:center}
.card{max-width:420px;margin:0 auto;background:#fff;border:1px solid #e3ded2;border-radius:16px;padding:28px 22px}
p{font-size:14px;line-height:1.5;color:#4a554e}a{color:#14532d;font-weight:600}</style></head>
<body><div class="card"><p>${escapeHtml(message)}</p>
<p><a href="paralleldrive://payment-return?status=cancelled">Return to the app</a></p>
</div></body></html>`;
}

// ─── POST /api/payments/razorpay/webhook ─────────────────────────────
// Raw body is mounted in app.ts BEFORE express.json — signature
// verification must see the exact bytes Razorpay sent.

razorpayPublicRouter.post(
  '/webhook',
  razorpayWebhookLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!webhookSecret) {
      res.status(503).json({ error: 'Webhook not configured' });
      return;
    }
    const rawBody = req.body as unknown;
    if (!Buffer.isBuffer(rawBody)) {
      res.status(400).json({ error: 'Raw body required' });
      return;
    }
    if (
      !verifyRazorpayWebhookSignature(
        rawBody,
        req.header('x-razorpay-signature'),
        webhookSecret
      )
    ) {
      res.status(401).json({ error: 'Invalid signature' });
      return;
    }
    let payload: {
      event?: unknown;
      created_at?: unknown;
      payload?: {
        payment?: { entity?: Record<string, unknown> };
        refund?: { entity?: Record<string, unknown> };
        order?: { entity?: Record<string, unknown> };
      };
    };
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      res.status(400).json({ error: 'Malformed JSON' });
      return;
    }
    const event = typeof payload.event === 'string' ? payload.event : '';
    const now = Date.now();
    const eventAtMs = clampRazorpayEventAtMs(payload.created_at, now);

    if (event === 'payment.captured' || event === 'order.paid') {
      const payment = { ...(payload.payload?.payment?.entity ?? {}) };
      // order.paid carries the order entity (with our notes); the
      // payment entity normally echoes them too. Prefer payment's.
      if (payment.notes === undefined && payload.payload?.order?.entity?.notes !== undefined) {
        payment.notes = payload.payload.order.entity.notes;
      }
      const orderId = typeof payment.order_id === 'string' ? payment.order_id : '';
      const { data: order, error } = await supabase
        .from('razorpay_orders')
        .select('order_id, user_id, plan, amount_paise, status, environment')
        .eq('order_id', orderId)
        .maybeSingle();
      if (error) {
        console.error('[razorpay/webhook] order read failed:', error.message);
        res.status(500).json({ error: 'Entitlement store unavailable' });
        return;
      }
      const decision = decideCapturedPayment(order as RazorpayOrderRow | null, payment);
      if (decision.action === 'ignore') {
        console.warn('[razorpay/webhook] captured ignored:', decision.reason);
        res.json({ ok: true, ignored: true });
        return;
      }
      const { data: result, error: rpcError } = await supabase.rpc(
        'apply_razorpay_payment',
        {
          p_payment_id: decision.paymentId,
          p_order_id: decision.orderId,
          p_user_id: decision.userId,
          p_plan: decision.plan.planId,
          p_amount_paise: decision.plan.amountPaise,
          p_duration_ms: decision.plan.days * DAY_MS,
          p_now_ms: now,
          p_event_at_ms: eventAtMs,
          p_environment: decision.environment,
        }
      );
      if (rpcError) {
        console.error('[razorpay/webhook] apply payment failed:', rpcError.message);
        res.status(500).json({ error: 'Entitlement store unavailable' });
        return;
      }
      invalidateProCache(decision.userId);
      res.json({ ok: true, result });
      return;
    }

    if (event === 'payment.failed') {
      // Audit only — a failed payment never grants. Recorded against
      // our order row when we have one; unknown orders are ignored.
      const payment = payload.payload?.payment?.entity ?? {};
      const orderId = typeof payment.order_id === 'string' ? payment.order_id : '';
      const paymentId = typeof payment.id === 'string' ? payment.id : '';
      const { data: order } = await supabase
        .from('razorpay_orders')
        .select('order_id, user_id, plan, amount_paise, status, environment')
        .eq('order_id', orderId)
        .maybeSingle();
      const plan = order ? razorpayPlan((order as RazorpayOrderRow).plan) : null;
      if (order && plan && /^pay_[A-Za-z0-9]+$/.test(paymentId)) {
        const { error } = await supabase.from('razorpay_payments').upsert(
          {
            payment_id: paymentId,
            order_id: orderId,
            user_id: (order as RazorpayOrderRow).user_id,
            plan: plan.planId,
            amount_paise: plan.amountPaise,
            status: 'failed',
            event_at_ms: eventAtMs,
          },
          { onConflict: 'payment_id', ignoreDuplicates: true }
        );
        if (error) {
          console.error('[razorpay/webhook] failed-payment audit failed:', error.message);
          res.status(500).json({ error: 'Entitlement store unavailable' });
          return;
        }
      }
      res.json({ ok: true });
      return;
    }

    if (event === 'refund.processed') {
      const refund = payload.payload?.refund?.entity ?? {};
      const decision = decideRefund(refund);
      if (decision.action === 'ignore') {
        console.warn('[razorpay/webhook] refund ignored:', decision.reason);
        res.json({ ok: true, ignored: true });
        return;
      }
      const { data: paymentRow, error: paymentError } = await supabase
        .from('razorpay_payments')
        .select('payment_id, user_id, plan, amount_paise, status')
        .eq('payment_id', decision.paymentId)
        .maybeSingle();
      if (paymentError) {
        console.error('[razorpay/webhook] payment read failed:', paymentError.message);
        res.status(500).json({ error: 'Entitlement store unavailable' });
        return;
      }
      const plan = paymentRow ? razorpayPlan(paymentRow.plan as string) : null;
      const shortenMs =
        paymentRow && plan
          ? refundShortenMs(plan, paymentRow.amount_paise as number, decision.refundAmountPaise)
          : 0;
      const { data: result, error: rpcError } = await supabase.rpc(
        'apply_razorpay_refund',
        {
          p_refund_id: decision.refundId,
          p_payment_id: decision.paymentId,
          p_amount_paise: decision.refundAmountPaise,
          p_shorten_ms: shortenMs,
          p_now_ms: now,
          p_event_at_ms: eventAtMs,
        }
      );
      if (rpcError) {
        console.error('[razorpay/webhook] apply refund failed:', rpcError.message);
        res.status(500).json({ error: 'Entitlement store unavailable' });
        return;
      }
      if (paymentRow?.user_id) invalidateProCache(paymentRow.user_id as string);
      res.json({ ok: true, result });
      return;
    }

    // payment.authorized / refund.created / anything else: ack, no-op.
    res.json({ ok: true, ignored: true });
  }
);
