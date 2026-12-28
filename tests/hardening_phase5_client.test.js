// Hardening pass, Phase 5: the real client purchase service with
// native modules and the network replaced (T-190, T-191, T-193, T-195).
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadGraph, tick } = require('./helpers/harness');

const DAY = 86400000;
const KEY = 'parallel_drive_pro_entitlement_v2';
const ME = 'me';

/** One app start. `server(path)` answers like the backend; null = offline. */
function app(t, { store = {}, server = () => null, realKey = false, dev = false, rc = {}, browser } = {}) {
  const before = { dev: globalThis.__DEV__, key: process.env.EXPO_PUBLIC_REVENUECAT_GOOGLE_KEY, unlock: process.env.EXPO_PUBLIC_PRO_TEST_UNLOCK };
  globalThis.__DEV__ = dev;
  delete process.env.EXPO_PUBLIC_PRO_TEST_UNLOCK;
  if (realKey) process.env.EXPO_PUBLIC_REVENUECAT_GOOGLE_KEY = 'goog_real';
  else delete process.env.EXPO_PUBLIC_REVENUECAT_GOOGLE_KEY;
  t.after(() => {
    globalThis.__DEV__ = before.dev;
    for (const [n, v] of [['EXPO_PUBLIC_REVENUECAT_GOOGLE_KEY', before.key], ['EXPO_PUBLIC_PRO_TEST_UNLOCK', before.unlock]]) {
      if (v === undefined) delete process.env[n]; else process.env[n] = v;
    }
  });
  const used = [];
  const calls = [];
  const free = { entitlements: { active: {} } };
  let listener = null;
  const s = { server, link: null };
  const native = (name, fn) => async (...a) => { used.push(name); return fn(...a); };
  const Purchases = {
    configure: () => used.push('configure'),
    addCustomerInfoUpdateListener: (f) => { listener = f; },
    getCustomerInfo: native('info', rc.info ?? (() => free)),
    logIn: native('logIn', () => ({ customerInfo: free })),
    restorePurchases: native('restore', rc.restore ?? (() => free)),
    getOfferings: native('offerings', () => ({ current: null })),
    purchasePackage: native('purchase', () => ({ customerInfo: free })),
  };
  const svc = loadGraph('frontend/src/services/purchaseService.ts', { pkgRoot: 'frontend', stubs: {
    'react-native': { Platform: { OS: 'android' }, Linking: { addEventListener: (_e, f) => { s.link = f; return { remove() {} }; } } },
    'expo-web-browser': { openAuthSessionAsync: async (url) => (browser ? browser(url, s) : { type: 'dismiss' }) },
    'react-native-purchases': { __esModule: true, default: Purchases },
    'expo-secure-store': {
      getItemAsync: async (k) => store[k] ?? null,
      setItemAsync: async (k, v) => { store[k] = v; },
      deleteItemAsync: async (k) => { delete store[k]; },
    },
    'frontend/src/services/supabaseClient': { API_URL: 'http://api', authFetch: async (path, init) => {
      calls.push(path);
      const r = await s.server(path, init);
      if (r === null) throw new Error('offline');
      return { ok: (r.status ?? 200) < 400, status: r.status ?? 200, json: async () => r };
    } },
  } });
  return Object.assign(s, { svc, store, used, calls, tellStore: (info) => listener(info), free });
}
const proAnswer = (ms = 20 * DAY, extra = {}) => ({ isPro: true, expiresAtMs: Date.now() + ms, enforced: true, orderStatus: null, ...extra });
const freeAnswer = (extra = {}) => ({ isPro: false, expiresAtMs: null, enforced: true, orderStatus: null, ...extra });
const fastTimers = (t) => {
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (f, ms, ...a) => real(f, Math.min(ms ?? 0, 1), ...a);
  t.after(() => { globalThis.setTimeout = real; });
};

test('T-190 (S17): a paid Razorpay buyer keeps Pro with no signal, until it expires', async (t) => {
  const store = {};
  const first = app(t, { store, server: () => proAnswer() });
  await first.svc.initPurchases(ME);
  assert.equal(await first.svc.isProUser(), true);
  const offline = app(t, { store });
  await offline.svc.initPurchases(ME);
  await offline.svc.identifyPurchasesUser(ME);
  assert.equal(await offline.svc.isProUser(), true);
  const saved = JSON.parse(store[KEY]);
  store[KEY] = JSON.stringify({ ...saved, expiresAtMs: Date.now() - 1 });
  const expired = app(t, { store });
  await expired.svc.identifyPurchasesUser(ME);
  assert.equal(await expired.svc.isProUser(), false);
});

test('T-190: after a refund the server\'s "not Pro" wins over the saved Pro', async (t) => {
  for (const realKey of [false, true]) {
    const store = {};
    const a = app(t, { store, realKey, server: () => proAnswer() });
    await a.svc.identifyPurchasesUser(ME);
    await a.svc.isProUser();
    const b = app(t, { store, realKey, server: () => freeAnswer() });
    await b.svc.identifyPurchasesUser(ME);
    assert.equal(await b.svc.isProUser(), false, `realKey ${realKey}`);
    const c = app(t, { store, realKey });
    await c.svc.identifyPurchasesUser(ME);
    assert.equal(await c.svc.isProUser(), false, 'and stays off without signal');
  }
});

test('T-190 (S17): Play saying "free" never wipes a saved Razorpay Pro', async (t) => {
  const store = {};
  const a = app(t, { store, realKey: true, server: () => proAnswer() });
  await a.svc.initPurchases(ME);
  assert.equal(await a.svc.isProUser(), true);
  a.tellStore(a.free);
  await tick();
  a.server = () => null;
  assert.equal(await a.svc.isProUser(), true, 'Play update');
  const b = app(t, { store, realKey: true });
  await b.svc.initPurchases(ME);
  assert.equal((await b.svc.restorePurchases()).isPro, true, 'restore while our server is down');
  const c = app(t, { store, realKey: true });
  await c.svc.initPurchases();
  await c.svc.identifyPurchasesUser(ME);
  assert.equal(await c.svc.isProUser(), true, 'sign-in to Play');
});

test('T-193: saved Pro belongs to one account; clock tricks and the old format fail', async (t) => {
  const base = { isPro: true, expiresAtMs: Date.now() + DAY, checkedAtMs: Date.now(), userId: ME };
  for (const [name, saved, want] of [
    ['own', base, true],
    ['other account', { ...base, userId: 'other' }, false],
    ['no account', { ...base, userId: null }, false],
    ['checked in the future', { ...base, checkedAtMs: Date.now() + DAY }, false],
    ['no expiry, 8 days old', { ...base, expiresAtMs: null, checkedAtMs: Date.now() - 8 * DAY }, false],
    ['broken', 'x', false],
  ]) {
    const a = app(t, { store: { [KEY]: JSON.stringify(saved), parallel_drive_pro_entitlement: 'true' } });
    await a.svc.identifyPurchasesUser(ME);
    assert.equal(await a.svc.isProUser(), want, name);
  }
});

const checkout = (answers, extra = {}) => (path) => {
  if (path.endsWith('/order')) return extra.order ?? { orderId: 'order_A', checkoutPath: '/api/payments/razorpay/checkout?order_id=order_A' };
  return answers.length > 1 ? answers.shift() : answers[0];
};
const option = { identifier: 'yearly' };

test('T-190: only a confirmed payment unlocks; every other ending says what happened', async (t) => {
  fastTimers(t);
  const back = (status) => () => ({ type: 'success', url: `paralleldrive://payment-return?status=${status}&order_id=order_A` });
  const run = async (answers, browser, extra) => {
    const a = app(t, { server: checkout(answers, extra), browser });
    await a.svc.identifyPurchasesUser(ME);
    const r = await a.svc.purchasePro(option);
    return { kind: r.kind, pro: await a.svc.isProUser(), a };
  };
  const wait = freeAnswer({ orderStatus: 'created' });
  let r = await run([wait, wait, proAnswer(DAY, { orderStatus: 'paid' })], back('success'));
  assert.deepEqual([r.kind, r.pro], ['success', true]);
  assert.deepEqual(r.a.used, [], 'Play is never asked');
  r = await run([wait], back('success'));
  assert.deepEqual([r.kind, r.pro], ['pending', false], 'a forged "success" link unlocks nothing');
  assert.equal((await run([wait], back('cancelled'))).kind, 'cancelled');
  assert.equal((await run([wait], () => ({ type: 'dismiss' }))).kind, 'cancelled');
  assert.equal((await run([freeAnswer({ orderStatus: 'failed' })], back('failed'))).kind, 'declined');
  assert.equal((await run([freeAnswer({ orderStatus: 'refunded' })], back('success'))).kind, 'error');
  assert.equal((await run([wait], back('success'), { order: { status: 503, error: 'Paused' } })).kind, 'unavailable');
  assert.equal((await run([wait], back('success'), { order: { orderId: 'order_A', checkoutPath: 'https://evil' } })).kind, 'error');
});

test('T-190: someone who already has Pro and cancels a top-up is not told it was bought', async (t) => {
  fastTimers(t);
  const a = app(t, {
    server: checkout([proAnswer(DAY, { orderStatus: 'created' })]),
    browser: () => ({ type: 'success', url: 'paralleldrive://payment-return?status=cancelled' }),
  });
  await a.svc.identifyPurchasesUser(ME);
  assert.equal((await a.svc.purchasePro(option)).kind, 'cancelled');
  assert.equal(await a.svc.isProUser(), true);
});

test('T-191: with demo Play keys nothing unlocks, Play is never called, Razorpay works', async (t) => {
  const a = app(t, { server: () => freeAnswer() });
  await a.svc.initPurchases(ME);
  assert.equal(await a.svc.isProUser(), false);
  assert.equal((await a.svc.getProPackages()).available, false);
  assert.equal((await a.svc.restorePurchases()).isPro, false);
  a.server = () => ({ status: 503, error: 'x' });
  assert.equal((await a.svc.purchasePro(option)).kind, 'unavailable');
  assert.deepEqual(a.used, []);
  a.server = () => proAnswer();
  assert.equal((await a.svc.restorePurchases()).isPro, true);
});

test('T-195: a partner\'s message unlocks nothing by itself', async (t) => {
  let grant = { granted: false };
  const a = app(t, { server: (p) => (p.includes('pro-grant') ? grant : freeAnswer()) });
  const asks = () => a.calls.filter((c) => c.includes('pro-grant')).length;
  a.svc.partnerProGrantHint('s1');
  await tick();
  assert.equal(await a.svc.hasProAccess(), false);
  for (let i = 0; i < 5; i++) a.svc.partnerProGrantHint('s1');
  await tick();
  assert.equal(asks(), 1, 'asked at most once in 30 seconds');
  grant = { granted: true, expiresAtMs: Date.now() + 400 * DAY };
  a.svc.verifyPartnerProGrant('s1', { force: true });
  await tick();
  assert.equal(a.svc.hasPartnerProGrant(), true);
  assert.equal(a.svc.hasPartnerProGrant(Date.now() + 49 * 3600000), false, 'never past 48 hours');
  grant = null;
  a.svc.verifyPartnerProGrant('s1', { force: true });
  await tick();
  assert.equal(a.svc.hasPartnerProGrant(), true, 'kept while our server is down');
  a.svc.verifyPartnerProGrant('s2', { force: true });
  assert.equal(a.svc.hasPartnerProGrant(), false, 'not carried to another drive');
});
