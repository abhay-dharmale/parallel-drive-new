// HARDEN-REPORT-2 regression tests. One block per finding ID.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const repoRoot = path.resolve(__dirname, '..');
// CRLF checkouts: normalise so source-string checks are stable.
const readSrc = (rel) =>
  fs.readFileSync(path.join(repoRoot, rel), 'utf8').replace(/\r\n/g, '\n');
const ts = require(path.join(repoRoot, 'frontend/node_modules/typescript'));

function loadTsModule(relPath, stubs = {}) {
  const out = ts.transpileModule(readSrc(relPath), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', out)(mod, mod.exports, (name) => {
    if (name === 'crypto') return crypto;
    if (name in stubs) return stubs[name];
    throw new Error(`unstubbed import ${name} in ${relPath}`);
  });
  return mod.exports;
}

const rz = loadTsModule('backend/src/lib/razorpay.ts');
const pe = loadTsModule('backend/src/lib/proEntitlement.ts');

const FULL = {
  RAZORPAY_KEY_ID: 'rzp_test_abc123',
  RAZORPAY_KEY_SECRET: 'x',
  RAZORPAY_WEBHOOK_SECRET: 'y',
};

// ── P1: half-configured deploy must not take money ─────────────────

test('P1 readiness: key + secret + webhook secret + kill switch, all or nothing', () => {
  assert.deepEqual(rz.razorpayReadiness(FULL), { ok: true, keyId: 'rzp_test_abc123' });
  // The old order route accepted this: money captured, webhook 503s,
  // Pro never granted.
  const noWebhook = { ...FULL, RAZORPAY_WEBHOOK_SECRET: '' };
  assert.deepEqual(rz.razorpayReadiness(noWebhook), { ok: false, code: 'PAYMENTS_NOT_CONFIGURED' });
  assert.equal(rz.razorpayReadiness({ ...FULL, RAZORPAY_KEY_SECRET: undefined }).ok, false);
  assert.equal(rz.razorpayReadiness({ ...FULL, RAZORPAY_KEY_ID: 'pk_live_x' }).ok, false);
  assert.deepEqual(
    rz.razorpayReadiness({ ...FULL, RAZORPAY_ORDERS_ENABLED: 'false' }),
    { ok: false, code: 'ORDERS_DISABLED' }
  );
  assert.equal(rz.razorpayReadiness({}).ok, false);
});

test('P1 wiring: order route AND checkout page both gate on readiness', () => {
  const route = readSrc('backend/src/routes/razorpay.ts');
  const orderAt = route.indexOf("'/order'");
  const checkoutAt = route.indexOf("'/checkout'");
  const webhookAt = route.indexOf("'/webhook'");
  const orderBody = route.slice(orderAt, route.indexOf("'/status'"));
  const checkoutBody = route.slice(checkoutAt, webhookAt);
  assert.ok(orderBody.includes('razorpayReadiness()'), 'order gated');
  assert.ok(checkoutBody.includes('razorpayReadiness()'), 'checkout page gated (kill switch stops old orders)');
  // Readiness is checked before any order row read / Pay button.
  assert.ok(checkoutBody.indexOf('razorpayReadiness()') < checkoutBody.indexOf("from('razorpay_orders')"));
});

// ── P2: test-mode grants never count once live ─────────────────────

test('P2 mode isolation truth table', () => {
  assert.equal(rz.entitlementHonouredInMode('test', 'live'), false);
  assert.equal(rz.entitlementHonouredInMode('test', 'test'), true);
  assert.equal(rz.entitlementHonouredInMode('live', 'live'), true);
  // Other rails / legacy rows are untouched.
  assert.equal(rz.entitlementHonouredInMode('SANDBOX', 'live'), true);
  assert.equal(rz.entitlementHonouredInMode('PRODUCTION', 'live'), true);
  assert.equal(rz.entitlementHonouredInMode(null, 'live'), true);
  assert.equal(rz.entitlementHonouredInMode('test', 'unknown'), true);
});

function loadProAccess(rowFor, counter = { reads: 0 }) {
  const supabase = {
    from(table) {
      if (table === 'session_participants' || table === 'session_pro_grace') {
        const sq = {
          select() { return sq; }, eq() { return sq; }, in() { return sq; }, order() { return sq; },
          async limit() { return { data: [], error: null }; },
          async maybeSingle() { return { data: null, error: null }; },
        };
        return sq;
      }
      if (table === 'sessions') {
        // No live drive grants Pro to this user.
        const sq = {
          select() { return sq; }, or() { return sq; }, in() { return sq; }, order() { return sq; },
          async limit() { return { data: [], error: null }; },
        };
        return sq;
      }
      assert.equal(table, 'pro_entitlements');
      let userId = null;
      const q = {
        select() { return q; },
        eq(_col, value) { userId = value; return q; },
        async maybeSingle() {
          counter.reads += 1;
          return { data: rowFor(userId), error: null };
        },
      };
      return q;
    },
  };
  return loadTsModule('backend/src/services/proAccess.ts', {
    './supabaseClient': { __esModule: true, default: supabase },
    '../lib/proEntitlement': pe,
    '../lib/razorpay': rz,
    './sessionParticipants': {
      fetchRoster: async (session) => [
        { userId: session.creator_id },
        ...(session.partner_id ? [{ userId: session.partner_id }] : []),
      ],
    },
  });
}

function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const k of Object.keys(saved)) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    });
}

test('P2 reader: a test-mode row stops granting when the live key is configured', async () => {
  const future = Date.now() + 365 * 86400000;
  const row = { is_pro: true, expires_at_ms: future, environment: 'test' };
  await withEnv({ RAZORPAY_KEY_ID: 'rzp_live_abc', RAZORPAY_WEBHOOK_SECRET: 'y' }, async () => {
    const pa = loadProAccess(() => row);
    const own = await pa.ownProStatus('u1');
    assert.equal(own.isPro, false, 'free test-UPI year does not survive go-live');
    assert.equal(await pa.userHasProAccess('u1'), false);
  });
  await withEnv({ RAZORPAY_KEY_ID: 'rzp_test_abc', RAZORPAY_WEBHOOK_SECRET: 'y' }, async () => {
    const pa = loadProAccess(() => row);
    assert.equal((await pa.ownProStatus('u1')).isPro, true, 'test mode still honours test grants');
  });
  await withEnv({ RAZORPAY_KEY_ID: 'rzp_live_abc', RAZORPAY_WEBHOOK_SECRET: 'y' }, async () => {
    const pa = loadProAccess(() => ({ ...row, environment: 'live' }));
    assert.equal((await pa.ownProStatus('u1')).isPro, true, 'live grants honoured');
  });
});

test('P2 migration: live purchase never stacks on test-mode days', () => {
  const mig = readSrc('supabase/migrations/20261223_razorpay_env_isolation.sql');
  assert.ok(mig.includes('create or replace function public.apply_razorpay_payment('));
  assert.ok(mig.includes("when is_pro and not (p_environment = 'live' and environment = 'test')"));
  assert.ok(mig.includes('greatest(p_now_ms, coalesce(v_current_expiry, 0)) + p_duration_ms'));
  assert.ok(mig.includes('pg_advisory_xact_lock'), 'replay lock kept');
  assert.ok(mig.includes("return 'duplicate'"), 'idempotency kept');
  assert.ok(mig.includes('revoke all on function public.apply_razorpay_payment'));
});

// ── P3: status polling reads fresh across serverless instances ─────

test('P3 /status reads the DB every call; gate reads stay cached', async () => {
  const counter = { reads: 0 };
  let row = null;
  await withEnv({ RAZORPAY_KEY_ID: 'rzp_test_abc', RAZORPAY_WEBHOOK_SECRET: 'y' }, async () => {
    const pa = loadProAccess(() => row, counter);
    assert.equal((await pa.ownProStatus('u1')).isPro, false);
    // Webhook grants on ANOTHER instance (no invalidate reaches us).
    row = { is_pro: true, expires_at_ms: Date.now() + 3 * 86400000, environment: 'test' };
    assert.equal((await pa.ownProStatus('u1')).isPro, true, 'old code served cached false for 60s');
    assert.equal(counter.reads, 2);
    // Music gate on the same instance now sees access, then caches.
    assert.equal(await pa.userHasProAccess('u1'), true);
    const before = counter.reads;
    await pa.userHasProAccess('u1');
    assert.equal(counter.reads, before, 'gate path still cached');
  });
});

// ── P4: anti-clickjacking + baseline headers ───────────────────────

test('P4 headers: checkout + join refuse framing; nosniff/no-referrer global', () => {
  const route = readSrc('backend/src/routes/razorpay.ts');
  const checkout = route.slice(route.indexOf("'/checkout'"), route.indexOf("'/webhook'"));
  assert.ok(checkout.includes("res.setHeader('X-Frame-Options', 'DENY')"));
  assert.ok(checkout.includes("frame-ancestors 'none'"));
  const app = readSrc('backend/src/app.ts');
  assert.ok(app.includes("app.disable('x-powered-by')"));
  assert.ok(app.includes("res.setHeader('X-Content-Type-Options', 'nosniff')"));
  assert.ok(app.includes("res.setHeader('Referrer-Policy', 'no-referrer')"));
  const join = app.slice(app.indexOf("app.get(['/join'"), app.indexOf('// ─── ROUTES'));
  assert.ok(join.includes("res.setHeader('X-Frame-Options', 'DENY')"));
  assert.ok(join.includes("default-src 'none'"));
  assert.ok(join.includes("frame-ancestors 'none'"));
  // Join page must stay self-contained so the CSP cannot break it.
  assert.ok(!/<script\s+src=|<link\s|<img\s/i.test(join), 'no external resources on join page');
});

// ── P5: separate webhook budgets ───────────────────────────────────

test('P5 Razorpay webhook has its own limiter (not RevenueCat\'s bucket)', () => {
  const route = readSrc('backend/src/routes/razorpay.ts');
  assert.ok(route.includes('razorpayWebhookLimiter'));
  assert.ok(!/\bwebhookLimiter\b/.test(route));
  const limiters = readSrc('backend/src/middleware/rateLimit.ts');
  assert.ok(limiters.includes('export const razorpayWebhookLimiter = rateLimit({'));
});

// ── P6: checkout return flow timing (client) ───────────────────────

test('P6 return deep link parsing: own scheme + known statuses only', () => {
  const svc = readSrc('frontend/src/services/purchaseService.ts');
  const start = svc.indexOf("const PAYMENT_RETURN_URL = 'paralleldrive://payment-return';");
  const end = svc.indexOf('function sleep(');
  const fnSrc = svc.slice(start, end);
  const out = ts.transpileModule(fnSrc, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod = { exports: {} };
  new Function('module', 'exports', out)(mod, mod.exports);
  const parse = mod.exports.paymentReturnStatusFromUrl;
  assert.equal(parse('paralleldrive://payment-return?status=success&order_id=order_A1'), 'success');
  assert.equal(parse('paralleldrive://payment-return?status=cancelled'), 'cancelled');
  assert.equal(parse('paralleldrive://payment-return?order_id=x&status=failed'), 'failed');
  assert.equal(parse('paralleldrive://payment-return?status=successX'), null);
  assert.equal(parse('paralleldrive://join?status=success'), null);
  assert.equal(parse('https://evil.example/?status=success'), null);
  assert.equal(parse(null), null);
});

test('P6 checkout waits for return/close before polling (Android opens resolve instantly)', () => {
  const svc = readSrc('frontend/src/services/purchaseService.ts');
  const fn = svc.slice(svc.indexOf('async function purchaseProViaRazorpay('),
    svc.indexOf('// ── Offerings / purchase / restore'));
  assert.ok(fn.includes('WebBrowser.openAuthSessionAsync('));
  assert.ok(!fn.includes('openBrowserAsync('), 'openBrowserAsync resolves on open on Android');
  assert.ok(fn.includes("returnStatus = 'closed'"));
  // Closing the tab is honest about an unknown outcome.
  assert.ok(fn.includes('If you completed a payment'));
  // The success deep link still never unlocks by itself.
  const successAt = fn.indexOf("kind: 'success'");
  assert.ok(fn.lastIndexOf('server?.isPro', successAt) > -1, 'success only after server isPro');
});

test('P7 IDOR script covers payment tables and payment RPCs', () => {
  const run = readSrc('scripts/idor-test/run.js');
  for (const t of ['razorpay_orders', 'razorpay_payments', 'razorpay_refunds']) {
    assert.ok(run.includes(`'${t}`) || run.includes(`${t}?`), t);
  }
  assert.ok(run.includes("'apply_razorpay_payment (grant self Pro)'"));
  assert.ok(run.includes("'apply_razorpay_refund (revoke A Pro)'"));
  assert.ok(run.includes('/api/payments/razorpay/status?order_id='));
  const readme = readSrc('scripts/idor-test/README.md');
  assert.ok(readme.includes('20261222_razorpay_payments.sql'));
  assert.ok(readme.includes('20261223_razorpay_env_isolation.sql'));
});

// ── S1: persisted partner-location poll skipped while broadcasts flow ──

test('S1 poll gate: skip while a broadcast arrived <25s ago (local clock)', () => {
  const NR = loadTsModule('frontend/src/services/networkResilience.ts');
  const gate = NR.shouldPollPersistedPartnerLocation;
  const t = 1_000_000;
  assert.equal(gate(t, 0), true, 'no broadcast yet: poll');
  assert.equal(gate(t, t - 5_000), false, 'fresh broadcast: skip');
  assert.equal(gate(t, t - 24_999), false);
  assert.equal(gate(t, t - 25_000), true, 'stale: fallback poll resumes');
  assert.equal(gate(t, t + 60_000), true, 'clock went backwards: poll (fail open)');
  // 25s sits above the 15s broadcast cadence ceiling.
  const cadence = loadTsModule('frontend/src/services/locationCadence.ts');
  assert.ok(NR.PERSISTED_POLL_SKIP_FRESH_MS > cadence.CADENCE_CEILING_MS);
  // Healthy drive-hour: 180 heartbeats/device -> 0 polls (was 180).
  const heartbeatsPerHour = 3_600_000 / 20_000;
  let polls = 0;
  for (let i = 0; i < heartbeatsPerHour; i++) {
    const now = t + i * 20_000;
    if (gate(now, now - 8_000)) polls++;
  }
  assert.equal(polls, 0);
});

test('S1 wiring: receipt time stamped after sender check; reset with the drive', () => {
  const ctx = readSrc('frontend/src/context/AppContext.tsx');
  const handler = ctx.slice(ctx.indexOf("channel.on('broadcast', { event: 'location_update' }"),
    ctx.indexOf("{ event: 'destination_set' }"));
  const senderAt = handler.indexOf('if (!isFromPartner(senderUserId))');
  const stampAt = handler.indexOf('fixReceivedAtRef.current.set(senderUserId as string, Date.now());');
  assert.ok(senderAt > -1 && stampAt > senderAt, 'forged/stray senders cannot suppress the poll');
  assert.ok(/membersNeedingStoredFix\([\s\S]{0,250}fixReceivedAtRef\.current,\s*Date\.now\(\)/.test(ctx));
  assert.ok(ctx.includes('fixReceivedAtRef.current.clear();'));
});

test('U1 privacy disclosure names the place-search providers honestly', () => {
  const modal = readSrc('frontend/src/components/PrivacyDisclosureModal.tsx');
  assert.ok(modal.includes('Photon (komoot) or Nominatim (OpenStreetMap)'));
  assert.ok(modal.includes('rounded to about 1 km'));
  // The claim matches the code: bias rounded to 2 decimals.
  const geo = readSrc('frontend/src/services/geocodingService.ts');
  assert.ok(geo.includes('Math.round(bias.latitude * 100) / 100'));
});

test('A1 deep-link ?code= gets the same [A-Z0-9]{6} check as the path form', () => {
  const nav = readSrc('frontend/src/navigation/RootNavigator.tsx');
  const start = nav.indexOf('export function extractSessionCodeFromUrl');
  const end = nav.indexOf('export default function RootNavigator');
  const out = ts.transpileModule(nav.slice(start, end), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod = { exports: {} };
  new Function('module', 'exports', 'console', out)(mod, mod.exports, { warn() {} });
  const parse = mod.exports.extractSessionCodeFromUrl;
  assert.equal(parse('paralleldrive://join?code=ke8vfn'), 'KE8VFN');
  assert.equal(parse('https://parallel-drive-new.vercel.app/join/KE8VFN'), 'KE8VFN');
  assert.equal(parse('paralleldrive://join?code=<svg/>'), null, 'old code accepted any 6 chars');
  assert.equal(parse('paralleldrive://join?code=AB%20CD1'), null);
  assert.equal(parse('paralleldrive://payment-return?status=success'), null);
});

test('Razorpay checkout exposes explicit Return CTA on success and updates fallback link on failure', () => {
  const rz = readSrc('backend/src/routes/razorpay.ts');
  assert.ok(rz.includes('id="doneBtn"'), 'manual Return CTA exists for Chrome Custom Tabs');
  assert.ok(rz.includes("doneBtn.style.display = 'block'"));
  assert.ok(rz.includes("returnLink.style.display = 'none'"), 'cancel link hidden after payment succeeds');
  assert.ok(rz.includes('returnLink.href = returnUrl;'), 'fallback link updated to failed/success status');
});

test('ProPaywallModal keeps checkout statusMsg pinned in footer above purchaseBtn', () => {
  const modal = readSrc('frontend/src/components/ProPaywallModal.tsx');
  const footerStart = modal.indexOf('<View style={styles.footer}>');
  const purchaseBtnAt = modal.indexOf('styles.purchaseBtn', footerStart);
  const statusAt = modal.indexOf('{statusMsg &&', footerStart);
  assert.ok(footerStart > -1 && purchaseBtnAt > footerStart);
  assert.ok(statusAt > footerStart && statusAt < purchaseBtnAt,
    'statusMsg must render inside sticky footer above the CTA button');
});

test('ActiveDriveScreen treats offline freshness cleanly and pads ScrollView above floating dock', () => {
  const screen = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
  assert.ok(screen.includes("const partnerOffline = freshness === 'offline';"));
  assert.ok(screen.includes("freshness !== 'live'"), 'stale styling must apply to offline/none too');
  assert.ok(screen.includes('Has Gone Quiet'), 'offline Theirs tap explains stopped updates');
  assert.ok(screen.includes('partnerLocation: partner?.location ?? previewPartnerLocation'),
    'meetEntryBlock distinguishes offline partner from missing fix');
  assert.ok(screen.includes('160 + Math.max(insets.bottom, 12)'),
    'Drive ScrollView clears floating dock + navigation bar insets');
});


test('checkout failed state stays on page for Try again; no-fix partner is Waiting', () => {
  const rz = readSrc('backend/src/routes/razorpay.ts');
  assert.ok(rz.includes("if (status !== 'failed') window.location.href = returnUrl;"));
  const drive = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
  assert.ok(drive.includes("partnerNoFix ? 'waiting'"));
  assert.ok(drive.includes("partnerNoFix ? 'Waiting'"));
});
