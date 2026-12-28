/**
 * razorpay.ts — pure Razorpay Pro decisions (test mode first).
 *
 * Web checkout is the GitHub-build payment path: the app creates an
 * order on the backend, Razorpay Checkout.js collects the money on a
 * hosted page, and ONLY the signed webhook grants Pro. This module
 * holds every decision that must not drift between the order route,
 * the webhook and the tests: the plan allowlist with server-side
 * prices, webhook signature verification, amount/user/plan binding,
 * expiry stacking and refund shortening. No I/O except crypto HMAC.
 *
 * All Razorpay plans are one payment, no auto-renew, no trial —
 * including Monthly/Yearly (Orders API, not Subscriptions). Days
 * stack on top of any active expiry and never shorten it.
 */

import crypto from 'crypto';

export type RazorpayPlanId = 'trip_3d' | 'trip_1w' | 'monthly' | 'yearly';

export interface RazorpayPlan {
  planId: RazorpayPlanId;
  title: string;
  /** Server-side price in paise. The client never supplies an amount. */
  amountPaise: number;
  days: number;
}

export const RAZORPAY_PLANS: Readonly<Record<RazorpayPlanId, RazorpayPlan>> = {
  trip_3d: { planId: 'trip_3d', title: 'Trip Pass · 3 days', amountPaise: 7900, days: 3 },
  trip_1w: { planId: 'trip_1w', title: 'Trip Pass · 1 week', amountPaise: 14900, days: 7 },
  monthly: { planId: 'monthly', title: 'Monthly', amountPaise: 14900, days: 30 },
  yearly: { planId: 'yearly', title: 'Yearly', amountPaise: 99900, days: 365 },
};

export const DAY_MS = 24 * 60 * 60 * 1000;

/** Allowlist lookup: anything else (incl. client-invented plans) is null. */
export function razorpayPlan(value: unknown): RazorpayPlan | null {
  if (typeof value !== 'string') return null;
  // Own keys only: 'constructor' and the like are not plans.
  return Object.prototype.hasOwnProperty.call(RAZORPAY_PLANS, value)
    ? RAZORPAY_PLANS[value as RazorpayPlanId]
    : null;
}

/**
 * Kill switch: RAZORPAY_ORDERS_ENABLED=false stops NEW orders only.
 * Webhooks for already-paid orders still grant, and existing grants
 * are honoured until expiry. Unset = enabled (keys still required).
 */
export function razorpayOrdersEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env.RAZORPAY_ORDERS_ENABLED !== 'false';
}

export type RazorpayReadiness =
  | { ok: true; keyId: string }
  | { ok: false; code: 'ORDERS_DISABLED' | 'PAYMENTS_NOT_CONFIGURED' };

/**
 * Can a buyer be sent to checkout right now? All three must hold:
 * kill switch on, a valid key pair, AND the webhook secret. Without
 * the webhook secret Razorpay would capture the money but every
 * webhook answers 503, so Pro is never granted (half-configured
 * deploy). Both the order route and the hosted checkout page use
 * this, so a kill switch also stops payment of already-created
 * orders.
 */
export function razorpayReadiness(
  env: NodeJS.ProcessEnv = process.env
): RazorpayReadiness {
  if (!razorpayOrdersEnabled(env)) return { ok: false, code: 'ORDERS_DISABLED' };
  const keyId = env.RAZORPAY_KEY_ID;
  if (!isRazorpayKeyId(keyId) || !env.RAZORPAY_KEY_SECRET || !env.RAZORPAY_WEBHOOK_SECRET) {
    return { ok: false, code: 'PAYMENTS_NOT_CONFIGURED' };
  }
  return { ok: true, keyId };
}

/**
 * Test-mode isolation. Test payments are free (public test UPI ids),
 * so once the live key is configured a grant recorded in test mode
 * must stop counting as Pro, and live purchases must not stack on
 * top of test days. Rows from other rails (RevenueCat writes
 * SANDBOX/PRODUCTION) and pre-launch rows are unaffected.
 */
export function entitlementHonouredInMode(
  rowEnvironment: unknown,
  keyEnvironment: 'test' | 'live' | 'unknown'
): boolean {
  return !(keyEnvironment === 'live' && rowEnvironment === 'test');
}

/** Key id shape: rzp_test_… / rzp_live_… (public id, safe on the page). */
export function isRazorpayKeyId(value: unknown): value is string {
  return typeof value === 'string' && /^rzp_(test|live)_[A-Za-z0-9]+$/.test(value);
}

export function razorpayEnvironment(keyId: string | undefined): 'test' | 'live' | 'unknown' {
  if (keyId?.startsWith('rzp_test_')) return 'test';
  if (keyId?.startsWith('rzp_live_')) return 'live';
  return 'unknown';
}

/**
 * Webhook signature: HMAC-SHA256 hex of the RAW request body with the
 * webhook secret, compared timing-safe. Parsed/re-serialised JSON
 * must never be verified — key order/whitespace would break (or be
 * forged around) the signature.
 */
export function verifyRazorpayWebhookSignature(
  rawBody: Buffer | string,
  signatureHeader: string | undefined,
  webhookSecret: string | undefined
): boolean {
  if (!webhookSecret || !signatureHeader) return false;
  const provided = signatureHeader.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(provided)) return false;
  const expected = crypto
    .createHmac('sha256', webhookSecret)
    .update(rawBody)
    .digest();
  const given = Buffer.from(provided, 'hex');
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

/** Future event timestamps clamp to now+5min (same cap as PR #47). */
export const RAZORPAY_EVENT_SKEW_CAP_MS = 5 * 60 * 1000;

export function clampRazorpayEventAtMs(createdAtSec: unknown, nowMs: number): number {
  const raw =
    typeof createdAtSec === 'number' && Number.isFinite(createdAtSec) && createdAtSec > 0
      ? createdAtSec * 1000
      : nowMs;
  return Math.min(raw, nowMs + RAZORPAY_EVENT_SKEW_CAP_MS);
}

/**
 * Stacking: a purchase extends from max(now, current expiry) — buying
 * while active adds days, buying after expiry starts today, and a
 * grant NEVER shortens an existing expiry.
 */
export function stackedExpiryMs(
  currentExpiryMs: number | null | undefined,
  plan: RazorpayPlan,
  nowMs: number
): number {
  const base = Math.max(nowMs, currentExpiryMs ?? 0);
  return base + plan.days * DAY_MS;
}

/**
 * Refund shortening: a full refund removes exactly the days that
 * payment granted; a partial refund removes the same fraction of
 * them. Result is floored at `nowMs` by the caller/RPC when it would
 * end Pro (never resurrects, never goes negative).
 */
export function refundShortenMs(
  plan: RazorpayPlan,
  paidAmountPaise: number,
  refundAmountPaise: number
): number {
  if (
    !Number.isFinite(paidAmountPaise) ||
    !Number.isFinite(refundAmountPaise) ||
    paidAmountPaise <= 0 ||
    refundAmountPaise <= 0
  ) {
    return 0;
  }
  const fraction = Math.min(1, refundAmountPaise / paidAmountPaise);
  return Math.round(plan.days * DAY_MS * fraction);
}

// ── Webhook binding decisions ───────────────────────────────────────

/** The order row WE wrote at order-creation time: binding authority. */
export interface RazorpayOrderRow {
  order_id: string;
  user_id: string;
  plan: string;
  amount_paise: number;
  status?: string | null;
  /** Key set the order was created with, written by our server. */
  environment?: string | null;
}

export interface RazorpayPaymentEntity {
  id?: unknown;
  order_id?: unknown;
  amount?: unknown;
  currency?: unknown;
  status?: unknown;
  notes?: unknown;
}

export type CapturedDecision =
  | { action: 'grant'; userId: string; plan: RazorpayPlan; paymentId: string; orderId: string; environment: 'test' | 'live' }
  | { action: 'ignore'; reason: string };

function notesRecord(notes: unknown): Record<string, unknown> {
  return notes && typeof notes === 'object' ? (notes as Record<string, unknown>) : {};
}

/**
 * Decide a payment.captured / order.paid event. Grants ONLY when:
 * - the payment belongs to an order row we created (unknown order =
 *   dashboard/foreign order, never grants),
 * - paid amount + currency exactly match the plan price we recorded
 *   (tampered/underpaid/overpaid grants nothing),
 * - order notes, when present, name the same user + plan as our row
 *   (checkout completed by someone else still grants the order's
 *   user only; a notes mismatch means something is wrong — ignore).
 * Replay/idempotency on payment id is enforced atomically in the
 * apply_razorpay_payment RPC; this decision is the binding gate.
 */
export function decideCapturedPayment(
  order: RazorpayOrderRow | null | undefined,
  payment: RazorpayPaymentEntity
): CapturedDecision {
  const paymentId = typeof payment.id === 'string' ? payment.id : '';
  const orderId = typeof payment.order_id === 'string' ? payment.order_id : '';
  if (!/^pay_[A-Za-z0-9]+$/.test(paymentId)) return { action: 'ignore', reason: 'bad_payment_id' };
  if (!order || order.order_id !== orderId) return { action: 'ignore', reason: 'unknown_order' };
  const plan = razorpayPlan(order.plan);
  if (!plan) return { action: 'ignore', reason: 'unknown_plan' };
  if (order.amount_paise !== plan.amountPaise) return { action: 'ignore', reason: 'order_amount_mismatch' };
  if (payment.amount !== plan.amountPaise) return { action: 'ignore', reason: 'amount_mismatch' };
  if (payment.currency !== 'INR') return { action: 'ignore', reason: 'currency_mismatch' };
  if (payment.status !== 'captured') return { action: 'ignore', reason: 'not_captured' };
  const notes = notesRecord(payment.notes);
  if (notes.user_id !== undefined && notes.user_id !== order.user_id) {
    return { action: 'ignore', reason: 'user_mismatch' };
  }
  if (notes.plan !== undefined && notes.plan !== order.plan) {
    return { action: 'ignore', reason: 'plan_mismatch' };
  }
  // Test or live comes only from our own order row. Payment notes are
  // set in the payer's browser, and the current key may have changed
  // since the order. An unmarked order never counts as live.
  const environment = order.environment === 'live' ? 'live' : 'test';
  return { action: 'grant', userId: order.user_id, plan, paymentId, orderId, environment };
}

export interface RazorpayRefundEntity {
  id?: unknown;
  payment_id?: unknown;
  amount?: unknown;
  currency?: unknown;
  status?: unknown;
}

export type RefundDecision =
  | { action: 'revoke'; refundId: string; paymentId: string; refundAmountPaise: number }
  | { action: 'ignore'; reason: string };

/** refund.processed only; refund.created/failed change nothing yet. */
export function decideRefund(refund: RazorpayRefundEntity): RefundDecision {
  const refundId = typeof refund.id === 'string' ? refund.id : '';
  const paymentId = typeof refund.payment_id === 'string' ? refund.payment_id : '';
  if (!/^rfnd_[A-Za-z0-9]+$/.test(refundId)) return { action: 'ignore', reason: 'bad_refund_id' };
  if (!/^pay_[A-Za-z0-9]+$/.test(paymentId)) return { action: 'ignore', reason: 'bad_payment_id' };
  if (refund.status !== 'processed') return { action: 'ignore', reason: 'not_processed' };
  if (typeof refund.amount !== 'number' || !Number.isFinite(refund.amount) || refund.amount <= 0) {
    return { action: 'ignore', reason: 'bad_amount' };
  }
  if (refund.currency !== undefined && refund.currency !== 'INR') {
    return { action: 'ignore', reason: 'currency_mismatch' };
  }
  return { action: 'revoke', refundId, paymentId, refundAmountPaise: refund.amount };
}

/** Rate-limit budgets (kept here so tests pin them, routes import). */
export const RAZORPAY_ORDER_RATE = { windowMs: 60 * 1000, max: 10 } as const;
export const RAZORPAY_STATUS_RATE = { windowMs: 60 * 1000, max: 60 } as const;
export const RAZORPAY_CHECKOUT_RATE = { windowMs: 60 * 1000, max: 60 } as const;
