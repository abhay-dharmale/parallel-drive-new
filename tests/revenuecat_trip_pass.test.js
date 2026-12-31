const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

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
  new Function('module', 'exports', 'require', out)(mod, mod.exports, () => {
    throw new Error(`unstubbed import in ${relPath}`);
  });
  return mod.exports;
}

const tp = loadTsModule('frontend/src/utils/tripPass.ts');
const DAY = 24 * 60 * 60 * 1000;
// Fixed "today": 2026-12-19 10:00 local.
const NOW = new Date(2026, 11, 19, 10, 0, 0).getTime();
const day = (offset) => NOW + offset * DAY;

test('catalogue matches approved prices and console IDs', () => {
  const byId = Object.fromEntries(tp.PRO_CATALOGUE.map((e) => [e.packageId, e]));
  assert.deepEqual(Object.keys(byId).sort(), ['monthly', 'trip_1w', 'trip_3d', 'yearly']);
  assert.equal(byId.trip_3d.indiaPriceInr, 79);
  assert.equal(byId.trip_3d.kind, 'prepaid');
  assert.equal(byId.trip_3d.basePlanId, 'trip-3day');
  assert.equal(byId.trip_1w.indiaPriceInr, 149);
  assert.equal(byId.trip_1w.kind, 'prepaid');
  assert.equal(byId.trip_1w.basePlanId, 'trip-1week');
  assert.equal(byId.monthly.indiaPriceInr, 249);
  assert.equal(byId.monthly.kind, 'auto-renew');
  assert.equal(byId.yearly.indiaPriceInr, 999);
  assert.equal(byId.yearly.trialDays, 7);
  assert.ok(tp.PRO_CATALOGUE.every((e) => e.productId === 'pro'));
  assert.equal(tp.PRO_ENTITLEMENT_ID, 'pro');
  assert.equal(tp.PRO_OFFERING_ID, 'default');
});

test('date -> tier mapping edge cases', () => {
  // 1-day trip: single 3-day pass.
  let plan = tp.planTripPass(day(0), day(0), NOW);
  assert.deepEqual(plan.purchases, ['trip_3d']);
  assert.equal(plan.tripDays, 1);
  assert.equal(plan.buyNow, true);

  // 3-day trip exactly.
  plan = tp.planTripPass(day(0), day(2), NOW);
  assert.deepEqual(plan.purchases, ['trip_3d']);
  assert.equal(plan.coverDays, 3);

  // 4 days: 1-week (₹149) beats 2x 3-day (₹158).
  plan = tp.planTripPass(day(0), day(3), NOW);
  assert.deepEqual(plan.purchases, ['trip_1w']);

  // 7 days: 1-week.
  plan = tp.planTripPass(day(0), day(6), NOW);
  assert.deepEqual(plan.purchases, ['trip_1w']);
  assert.equal(plan.totalInr, 149);

  // 10 days (21st-30th shape): 1-week + 3-day top-up, ₹228.
  plan = tp.planTripPass(day(2), day(11), NOW);
  assert.equal(plan.tripDays, 10);
  assert.deepEqual(plan.purchases, ['trip_1w', 'trip_3d']);
  assert.equal(plan.totalInr, 228);
  assert.equal(plan.coverDays, 10);
  assert.equal(plan.buyNow, false);
  assert.match(plan.hint, /buy on/i);

  // 30 days: cheapest prepaid cover still returned for comparison.
  plan = tp.planTripPass(day(0), day(29), NOW);
  assert.ok(plan.coverDays >= 30);
  assert.equal(plan.tripDays, 30);

  // Trip already under way: only remaining days need cover.
  plan = tp.planTripPass(day(-5), day(1), NOW);
  assert.equal(plan.tripDays, 7);
});

test('remaining-days cover is cheapest, past/invalid dates error', () => {
  // Started 5 days ago, ends tomorrow: 2 days left -> one 3-day pass.
  const plan = tp.planTripPass(day(-5), day(1), NOW);
  assert.deepEqual(plan.purchases, ['trip_3d']);

  assert.ok(tp.planTripPass(day(-10), day(-1), NOW).error, 'past trip errors');
  assert.ok(tp.planTripPass(day(5), day(2), NOW).error, 'end before start errors');
  assert.ok(tp.planTripPass(NaN, day(2), NOW).error, 'NaN errors');
});

test('expiry preview stacks top-ups on existing expiry', () => {
  const first = tp.expiryAfterPurchase('trip_1w', NOW, null);
  assert.equal(first, NOW + 7 * DAY);
  const topped = tp.expiryAfterPurchase('trip_3d', NOW + DAY, first);
  assert.equal(topped, NOW + 10 * DAY);
  // Expired entitlement: base is now, not the stale expiry.
  assert.equal(tp.expiryAfterPurchase('trip_3d', NOW, NOW - DAY), NOW + 3 * DAY);
});

test('offline cached entitlement honesty', () => {
  assert.equal(tp.cachedEntitlementUsable(null, NOW), false);
  assert.equal(
    tp.cachedEntitlementUsable({ isPro: false, expiresAtMs: NOW + DAY, checkedAtMs: NOW }, NOW),
    false
  );
  // Prepaid with future expiry: usable offline until expiry, not after.
  const prepaid = { isPro: true, expiresAtMs: NOW + 3 * DAY, checkedAtMs: NOW };
  assert.equal(tp.cachedEntitlementUsable(prepaid, NOW + 2 * DAY), true);
  assert.equal(tp.cachedEntitlementUsable(prepaid, NOW + 3 * DAY + 1), false);
  // Auto-renew, no expiry: bounded grace after last check, then closed.
  const auto = { isPro: true, expiresAtMs: null, checkedAtMs: NOW };
  assert.equal(tp.cachedEntitlementUsable(auto, NOW + 6 * DAY), true);
  assert.equal(tp.cachedEntitlementUsable(auto, NOW + 8 * DAY), false);
});

test('partner grant expiry is validated and clamped', () => {
  assert.equal(tp.partnerGrantExpiry(NOW + DAY, NOW), NOW + DAY);
  assert.equal(tp.PARTNER_GRANT_MAX_MS, 48 * 60 * 60 * 1000, 'grant capped at 48h');
  assert.equal(tp.partnerGrantExpiry(NOW - DAY, NOW), null);
  assert.equal(tp.partnerGrantExpiry('tomorrow', NOW), null);
  assert.equal(tp.partnerGrantExpiry(NaN, NOW), null);
  assert.equal(tp.partnerGrantExpiry(NOW + 10 * 365 * DAY, NOW), NOW + tp.PARTNER_GRANT_MAX_MS);
});

test('purchase error mapping', () => {
  assert.equal(tp.mapPurchaseError({ userCancelled: true }).kind, 'cancelled');
  assert.equal(tp.mapPurchaseError({ code: 'PAYMENT_PENDING_ERROR' }).kind, 'pending');
  assert.equal(tp.mapPurchaseError({ message: 'Payment pending' }).kind, 'pending');
  assert.equal(tp.mapPurchaseError({ code: 'PRODUCT_ALREADY_PURCHASED_ERROR' }).kind, 'already-owned');
  assert.equal(tp.mapPurchaseError({ code: 'PURCHASE_INVALID_ERROR' }).kind, 'declined');
  assert.equal(tp.mapPurchaseError({ message: 'Card declined' }).kind, 'declined');
  assert.equal(tp.mapPurchaseError({ code: 'STORE_PROBLEM_ERROR' }).kind, 'unavailable');
  assert.equal(tp.mapPurchaseError({ code: 'NETWORK_ERROR' }).kind, 'error');
  assert.equal(tp.mapPurchaseError(null).kind, 'error');
  assert.match(tp.mapPurchaseError({ userCancelled: true }).message, /Nothing was charged/);
});

test('paywall + service contracts: honest unavailable, no fake unlock', () => {
  const svc = readSrc('frontend/src/services/purchaseService.ts');
  assert.ok(!svc.includes('$2.99') && !svc.includes('lifetime'), 'old fake catalogue gone');
  assert.ok(svc.includes('not available yet'), 'unavailable state is honest');
  assert.ok(svc.includes('addCustomerInfoUpdateListener'), 'entitlement listener wired');
  assert.ok(svc.includes('hasProAccess'), 'partner-grant aware gate exported');
  const paywall = readSrc('frontend/src/components/ProPaywallModal.tsx');
  assert.ok(paywall.includes('everyone in the drive rides free'), 'group-free messaging');
  assert.ok(paywall.includes('7-day free trial'), 'trial wording');
  assert.ok(paywall.includes('Not available yet'), 'disabled buy state');
  assert.ok(!paywall.includes('#111827') && !paywall.includes('#1DB954'),
    'theme tokens only, no hardcoded brand hex (light+dark)');
  const ctx = readSrc('frontend/src/context/AppContext.tsx');
  assert.ok(ctx.includes("event: 'pro_status'"), 'host grant broadcast');
  assert.ok(ctx.includes('isFromPartner(payload.sourceUserId)'), 'grant is sender-bound');
  assert.ok(ctx.includes('identifyPurchasesUser'), 'RC appUserID bound to Supabase user');
});

test('backend webhook fails closed and migration locks the table', () => {
  const hook = readSrc('backend/src/routes/revenuecatWebhook.ts');
  assert.ok(hook.includes('REVENUECAT_WEBHOOK_SECRET'));
  assert.ok(hook.includes('status(503)'), 'unset secret -> 503, does nothing');
  assert.ok(hook.includes('timingSafeEqual'), 'constant-time secret check');
  const mig = readSrc('supabase/migrations/20261219_pro_entitlements.sql');
  assert.ok(/enable row level security/i.test(mig));
  assert.ok(!/create policy/i.test(mig), 'no client policies: fail closed');
});

test('audit hardening: bounds, clock, webhook, cache', () => {
  // Absurd trip range errors instead of quadratic combo loop.
  assert.ok(tp.planTripPass(day(0), day(5000), NOW).error);
  // Cache checked in the future (clock moved back) fails closed.
  assert.equal(
    tp.cachedEntitlementUsable({ isPro: true, expiresAtMs: null, checkedAtMs: NOW + 30 * DAY }, NOW),
    false
  );
  assert.equal(
    tp.cachedEntitlementUsable({ isPro: true, expiresAtMs: 'soon', checkedAtMs: NOW }, NOW),
    false
  );
  const svc = readSrc('frontend/src/services/purchaseService.ts');
  assert.ok(svc.includes('deleteItemAsync(LEGACY_PRO_KEY)'), 'legacy cache deleted, not honoured');
  assert.ok(!svc.includes("legacy === 'true'"), 'no forever legacy grant');
  assert.ok(svc.includes('ENTITLEMENT_TTL_MS'), 'in-memory entitlement TTL');
  assert.ok(svc.includes('offeringsInFlight'), 'offerings singleflight');
  assert.ok(svc.includes('parsed.userId !== identifiedUserId'), 'cache bound to account');
  const hook = readSrc('backend/src/routes/revenuecatWebhook.ts');
  assert.ok(hook.includes('webhookLimiter'), 'webhook rate-limited');
  assert.ok(hook.includes("environment === 'SANDBOX'"), 'sandbox never grants in prod');
  assert.ok(hook.includes('isKnownEntitlementEvent'), 'event allowlist');
  const proLib = readSrc('backend/src/lib/proEntitlement.ts');
  assert.ok(proLib.includes('GRANTING_EVENTS'), 'allowlist defined in shared lib');
  assert.ok(hook.includes('apply_pro_entitlement'), 'monotonic RPC apply');
  assert.ok(hook.includes('UUID_RE'), 'app_user_id validated as UUID');
  const mig = readSrc('supabase/migrations/20261219_pro_entitlements.sql');
  assert.ok(mig.includes('last_event_at_ms >= pro_entitlements.last_event_at_ms'), 'replay guard in SQL');
  assert.ok(/revoke all on function/i.test(mig), 'RPC service-role only');
  const ctx = readSrc('frontend/src/context/AppContext.tsx');
  assert.ok(ctx.includes('48 * 60 * 60 * 1000'), 'broadcast grant capped 48h');
  assert.ok(ctx.includes('lastProAnnounceRef'), 'announce deduped');
});
