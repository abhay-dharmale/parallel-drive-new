const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const repoRoot = path.resolve(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');
const ts = require(path.join(repoRoot, 'frontend/node_modules/typescript'));

function loadTsModule(relPath) {
  const src = readSrc(relPath);
  const out = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', out)(mod, mod.exports, (name) => {
    if (name === 'crypto') return crypto;
    throw new Error(`unstubbed import ${name} in ${relPath}`);
  });
  return mod.exports;
}

const rz = loadTsModule('backend/src/lib/razorpay.ts');
const pe = loadTsModule('backend/src/lib/proEntitlement.ts');
const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const USER = 'aaaaaaaa-1111-2222-3333-444444444444';
const OTHER = 'bbbbbbbb-1111-2222-3333-444444444444';

const orderRow = {
  order_id: 'order_ABC123',
  user_id: USER,
  plan: 'trip_1w',
  amount_paise: 14900,
  status: 'created',
};
const captured = {
  id: 'pay_XYZ789',
  order_id: 'order_ABC123',
  amount: 14900,
  currency: 'INR',
  status: 'captured',
  notes: { user_id: USER, plan: 'trip_1w' },
};

// ── Plan allowlist / server-side prices ─────────────────────────────

test('plan allowlist: exact paise + days, unknown plans rejected', () => {
  assert.equal(rz.razorpayPlan('trip_3d').amountPaise, 7900);
  assert.equal(rz.razorpayPlan('trip_3d').days, 3);
  assert.equal(rz.razorpayPlan('trip_1w').amountPaise, 14900);
  assert.equal(rz.razorpayPlan('trip_1w').days, 7);
  assert.equal(rz.razorpayPlan('monthly').amountPaise, 14900);
  assert.equal(rz.razorpayPlan('monthly').days, 30);
  assert.equal(rz.razorpayPlan('yearly').amountPaise, 99900);
  assert.equal(rz.razorpayPlan('yearly').days, 365);
  for (const bad of ['lifetime', 'trip_30d', '', 149, null, undefined, {}]) {
    assert.equal(rz.razorpayPlan(bad), null, String(bad));
  }
});

test('kill switch: only exact false disables new orders', () => {
  assert.equal(rz.razorpayOrdersEnabled({}), true);
  assert.equal(rz.razorpayOrdersEnabled({ RAZORPAY_ORDERS_ENABLED: 'true' }), true);
  assert.equal(rz.razorpayOrdersEnabled({ RAZORPAY_ORDERS_ENABLED: 'false' }), false);
});

// ── Webhook signature ───────────────────────────────────────────────

test('signature: valid HMAC over raw body passes, tampered fails', () => {
  const secret = 'test-webhook-secret';
  const raw = Buffer.from(JSON.stringify({ event: 'payment.captured', amount: 14900 }));
  const sig = crypto.createHmac('sha256', secret).update(raw).digest('hex');
  assert.equal(rz.verifyRazorpayWebhookSignature(raw, sig, secret), true);
  // Tampered body with the original signature.
  const tampered = Buffer.from(JSON.stringify({ event: 'payment.captured', amount: 100 }));
  assert.equal(rz.verifyRazorpayWebhookSignature(tampered, sig, secret), false);
  // Wrong secret / missing / malformed headers all fail closed.
  assert.equal(rz.verifyRazorpayWebhookSignature(raw, sig, 'other-secret'), false);
  assert.equal(rz.verifyRazorpayWebhookSignature(raw, undefined, secret), false);
  assert.equal(rz.verifyRazorpayWebhookSignature(raw, sig, undefined), false);
  assert.equal(rz.verifyRazorpayWebhookSignature(raw, 'zz', secret), false);
  assert.equal(rz.verifyRazorpayWebhookSignature(raw, sig.slice(2), secret), false);
});

// ── Captured-payment binding ────────────────────────────────────────

test('captured: exact binding grants the order user', () => {
  const d = rz.decideCapturedPayment(orderRow, captured);
  assert.equal(d.action, 'grant');
  assert.equal(d.userId, USER);
  assert.equal(d.plan.planId, 'trip_1w');
});

test('captured: tampered/under/overpaid amount grants nothing', () => {
  for (const amount of [100, 14899, 14901, 99900, '14900', null]) {
    const d = rz.decideCapturedPayment(orderRow, { ...captured, amount });
    assert.equal(d.action, 'ignore', String(amount));
  }
  // Order row itself inconsistent with plan price: also nothing.
  const d = rz.decideCapturedPayment({ ...orderRow, amount_paise: 100 }, { ...captured, amount: 100 });
  assert.equal(d.action, 'ignore');
});

test('captured: wrong user / plan in notes, unknown order, currency, status', () => {
  const cases = [
    [{ ...captured, notes: { user_id: OTHER, plan: 'trip_1w' } }, 'user_mismatch'],
    [{ ...captured, notes: { user_id: USER, plan: 'yearly' } }, 'plan_mismatch'],
    [{ ...captured, order_id: 'order_OTHER' }, 'unknown_order'],
    [{ ...captured, currency: 'USD' }, 'currency_mismatch'],
    [{ ...captured, status: 'authorized' }, 'not_captured'],
    [{ ...captured, status: 'failed' }, 'not_captured'],
    [{ ...captured, id: 'not-a-payment' }, 'bad_payment_id'],
  ];
  for (const [payment, reason] of cases) {
    const d = rz.decideCapturedPayment(orderRow, payment);
    assert.deepEqual([d.action, d.reason], ['ignore', reason], reason);
  }
  // No order row at all (dashboard/foreign order): never grants.
  assert.equal(rz.decideCapturedPayment(null, captured).action, 'ignore');
  // Notes absent: our order row is the authority, still grants.
  const { notes, ...noNotes } = captured;
  assert.equal(rz.decideCapturedPayment(orderRow, noNotes).action, 'grant');
});

// ── Expiry stacking / refund maths ──────────────────────────────────

test('stacking: extends from max(now, expiry), never shortens', () => {
  const plan = rz.razorpayPlan('trip_3d');
  assert.equal(rz.stackedExpiryMs(null, plan, NOW), NOW + 3 * DAY);
  assert.equal(rz.stackedExpiryMs(NOW - DAY, plan, NOW), NOW + 3 * DAY);
  assert.equal(rz.stackedExpiryMs(NOW + 10 * DAY, plan, NOW), NOW + 13 * DAY);
  const yearly = rz.razorpayPlan('yearly');
  assert.equal(rz.stackedExpiryMs(NOW + DAY, yearly, NOW), NOW + 366 * DAY);
});

test('refund: full removes granted days, partial pro-rata, junk = 0', () => {
  const plan = rz.razorpayPlan('trip_1w');
  assert.equal(rz.refundShortenMs(plan, 14900, 14900), 7 * DAY);
  assert.equal(rz.refundShortenMs(plan, 14900, 7450), Math.round(3.5 * DAY));
  assert.equal(rz.refundShortenMs(plan, 14900, 999999), 7 * DAY); // capped
  assert.equal(rz.refundShortenMs(plan, 0, 100), 0);
  assert.equal(rz.refundShortenMs(plan, 14900, 0), 0);
  assert.equal(rz.refundShortenMs(plan, NaN, 100), 0);
});

test('refund decision: processed only, ids + amount validated', () => {
  const ok = rz.decideRefund({
    id: 'rfnd_ABC', payment_id: 'pay_XYZ789', amount: 14900, currency: 'INR', status: 'processed',
  });
  assert.equal(ok.action, 'revoke');
  for (const bad of [
    { id: 'rfnd_ABC', payment_id: 'pay_XYZ789', amount: 14900, status: 'created' },
    { id: 'rfnd_ABC', payment_id: 'pay_XYZ789', amount: 0, status: 'processed' },
    { id: 'nope', payment_id: 'pay_XYZ789', amount: 14900, status: 'processed' },
    { id: 'rfnd_ABC', payment_id: 'nope', amount: 14900, status: 'processed' },
    { id: 'rfnd_ABC', payment_id: 'pay_XYZ789', amount: 14900, currency: 'USD', status: 'processed' },
  ]) {
    assert.equal(rz.decideRefund(bad).action, 'ignore');
  }
});

test('event timestamp: future clamped to now+5min, junk = now', () => {
  assert.equal(rz.clampRazorpayEventAtMs(NOW / 1000 + 86400, NOW), NOW + 5 * 60 * 1000);
  assert.equal(rz.clampRazorpayEventAtMs(NOW / 1000 - 60, NOW), NOW - 60_000);
  assert.equal(rz.clampRazorpayEventAtMs('soon', NOW), NOW);
  assert.equal(rz.clampRazorpayEventAtMs(0, NOW), NOW);
});

// ── Enforcement + rate budgets ──────────────────────────────────────

test('gate enforced by razorpay webhook secret or explicit flag', () => {
  assert.equal(pe.proGateEnforced({}), false);
  assert.equal(pe.proGateEnforced({ RAZORPAY_WEBHOOK_SECRET: 'x' }), true);
  assert.equal(pe.proGateEnforced({ REVENUECAT_WEBHOOK_SECRET: 'x' }), true);
  assert.equal(pe.proGateEnforced({ PRO_GATE_ENFORCED: 'true' }), true);
  assert.equal(pe.proGateEnforced({ PRO_GATE_ENFORCED: 'false' }), false);
});

test('rate budgets: orders 10/min, status+checkout 60/min', () => {
  assert.equal(rz.RAZORPAY_ORDER_RATE.max, 10);
  assert.equal(rz.RAZORPAY_STATUS_RATE.max, 60);
  assert.equal(rz.RAZORPAY_CHECKOUT_RATE.max, 60);
  const limiters = readSrc('backend/src/middleware/rateLimit.ts');
  assert.ok(limiters.includes('razorpayOrderLimiter'));
  assert.ok(limiters.includes('req.userId'), 'order limit is per-user');
});

// ── Wiring contracts ────────────────────────────────────────────────

test('routes: auth, kill switch, no client amount, raw-body webhook', () => {
  const route = readSrc('backend/src/routes/razorpay.ts');
  assert.ok(route.includes("'/order'") && route.includes('requireAuth'));
  assert.ok(route.includes('razorpayReadiness()')); // kill switch + full config (HARDEN-2 P1)
  assert.ok(route.includes('ORDERS_DISABLED'));
  assert.ok(!route.includes('req.body.amount'), 'client amount never read');
  assert.ok(!route.includes('body?.amount'), 'client amount never read');
  assert.ok(route.includes('notes: { user_id: userId, plan: plan.planId, env: razorpayEnvironment(keyId) }'));
  assert.ok(route.includes('verifyRazorpayWebhookSignature'));
  assert.ok(route.includes("req.header('x-razorpay-signature')"));
  assert.ok(route.includes('Buffer.isBuffer(rawBody)'));
  assert.ok(route.includes('apply_razorpay_payment'));
  assert.ok(route.includes('apply_razorpay_refund'));
  assert.ok(route.includes('invalidateProCache'));
  assert.ok(route.includes('paralleldrive://payment-return'));
  assert.ok(route.includes('checkout.razorpay.com/v1/checkout.js'));
  // Secrets env-only: referenced by name, never a literal value.
  assert.ok(route.includes('process.env.RAZORPAY_KEY_SECRET'));
  assert.ok(route.includes('process.env.RAZORPAY_WEBHOOK_SECRET'));
  assert.ok(!/rzp_(test|live)_[A-Za-z0-9]{8,}/.test(route), 'no key literal in routes');

  const app = readSrc('backend/src/app.ts');
  const rawAt = app.indexOf("express.raw({ type: 'application/json'");
  const jsonAt = app.indexOf("express.json({ limit: '1mb' })");
  assert.ok(rawAt > -1 && jsonAt > -1 && rawAt < jsonAt, 'raw parser before json');
  assert.ok(app.includes("'/api/payments/razorpay/webhook'"));
  assert.ok(app.includes('razorpayPublicRouter') && app.includes('razorpayRouter'));
});

test('migration: RLS no policies, idempotent RPCs, stacking, revoke', () => {
  const mig = readSrc('supabase/migrations/20261222_razorpay_payments.sql');
  for (const table of ['razorpay_orders', 'razorpay_payments', 'razorpay_refunds']) {
    assert.ok(mig.includes(`alter table public.${table} enable row level security`), table);
  }
  assert.ok(!/create policy/i.test(mig), 'no client policies: fail closed');
  assert.ok(mig.includes("return 'duplicate'"), 'replay idempotent');
  assert.ok(mig.includes('greatest(p_now_ms, coalesce(v_current_expiry, 0)) + p_duration_ms'),
    'stacking from max(now, expiry)');
  assert.ok(mig.includes('v_expiry - p_shorten_ms'), 'refund shortens');
  assert.ok(mig.includes("status = 'refunded'"), 'refund-before-capture recorded');
  assert.ok(mig.includes('revoke all on function public.apply_razorpay_payment'));
  assert.ok(mig.includes('revoke all on function public.apply_razorpay_refund'));
  // No card data columns, ever.
  assert.ok(!/card|upi_id|vpa|bank/i.test(mig.replace(/--.*$/gm, '')), 'no card/UPI storage');
});

test('app: web checkout first, server-verified unlock, honest states', () => {
  const svc = readSrc('frontend/src/services/purchaseService.ts');
  assert.ok(svc.includes('/api/payments/razorpay/order'));
  assert.ok(svc.includes('/api/payments/razorpay/status'));
  assert.ok(svc.includes('openAuthSessionAsync')); // HARDEN-2 P6
  assert.ok(svc.includes("kind: 'pending'"), 'pending state exists');
  assert.ok(svc.includes('refreshServerProEntitlement'));
  assert.ok(svc.includes("source: 'server'"));
  // Test-unlock behaviour preserved.
  assert.ok(svc.includes("EXPO_PUBLIC_PRO_TEST_UNLOCK === 'true'"));
  const paywall = readSrc('frontend/src/components/ProPaywallModal.tsx');
  assert.ok(paywall.includes('no auto-renew'));
  assert.ok(paywall.includes('server verifies'));
  const nav = readSrc('frontend/src/navigation/RootNavigator.tsx');
  assert.ok(nav.includes('paralleldrive://payment-return'));
});

test('docs + env example: names only, webhook path, no secret values', () => {
  const docs = readSrc('docs/razorpay-setup.md');
  assert.ok(docs.includes('/api/payments/razorpay/webhook'));
  for (const name of [
    'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET',
    'RAZORPAY_ORDERS_ENABLED', 'PRO_GATE_ENFORCED',
  ]) {
    assert.ok(docs.includes(name), name);
  }
  const envExample = readSrc('backend/.env.example');
  assert.ok(envExample.includes('RAZORPAY_KEY_ID='));
  assert.ok(!/rzp_(test|live)_[A-Za-z0-9]{8,}/.test(envExample), 'no key literal in env example');
});

test('captured: environment binds to order notes, not current key (HARDEN-2 verify)', () => {
  const testOrder = { ...captured, notes: { user_id: USER, plan: 'trip_1w', env: 'test' } };
  assert.equal(rz.decideCapturedPayment(orderRow, testOrder).environment, 'test');
  const liveOrder = { ...captured, notes: { user_id: USER, plan: 'trip_1w', env: 'live' } };
  assert.equal(rz.decideCapturedPayment(orderRow, liveOrder).environment, 'live');
  const forged = { ...captured, notes: { user_id: USER, plan: 'trip_1w', env: 'prod' } };
  assert.equal(rz.decideCapturedPayment(orderRow, forged).environment, 'unknown');
  const route = readSrc('backend/src/routes/razorpay.ts');
  assert.ok(route.includes('env: razorpayEnvironment(keyId)'), 'order creation stamps env in notes');
  assert.ok(route.includes("decision.environment !== 'unknown'"), 'webhook prefers order env');
});
