// Hardening pass, Phase 5: the real payment, Play webhook and Pro
// access code against in-memory tables (T-176 to T-182, T-186 to
// T-189, T-192). Fake keys; the Razorpay API is replaced.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const { repoRoot, loadGraph, fakeSupabase, readSrc } = require('./helpers/harness');

const express = require(path.join(repoRoot, 'backend/node_modules/express'));
const DAY = 86400000;
const SECRET = 'fake-webhook-secret';
const U = (n) => `00000000-0000-4000-8000-00000000000${n}`;
const realFetch = globalThis.fetch;
const LIVE = { RAZORPAY_KEY_ID: 'rzp_live_FAKE', RAZORPAY_KEY_SECRET: 'x', RAZORPAY_WEBHOOK_SECRET: SECRET };
const TEST = { ...LIVE, RAZORPAY_KEY_ID: 'rzp_test_FAKE' };
const NAMES = [...Object.keys(LIVE), 'RAZORPAY_ORDERS_ENABLED', 'REVENUECAT_WEBHOOK_SECRET', 'NODE_ENV', 'PRO_GATE_ENFORCED'];

function useEnv(t, env) {
  const before = Object.fromEntries(NAMES.map((k) => [k, process.env[k]]));
  const set = (values) => {
    for (const k of NAMES) {
      if (values[k] === undefined) delete process.env[k];
      else process.env[k] = values[k];
    }
  };
  set(env);
  t.after(() => set(before));
  return set;
}

async function start(t, { tables = {}, rpc = {}, hooks = {}, upstream } = {}) {
  const sb = fakeSupabase({ tables, hooks, rpc: {
    apply_razorpay_payment: async () => ({ data: 'granted', error: null }),
    apply_razorpay_refund: async () => ({ data: 'revoked', error: null }),
    apply_pro_entitlement: async () => ({ data: null, error: null }),
    ...rpc,
  } });
  sb.auth = { getUser: async (token) => ({ data: { user: { id: token } }, error: null }) };
  const redis = new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : async () => null) });
  const stubs = {
    'backend/src/services/supabaseClient': { __esModule: true, default: sb, supabase: sb },
    'backend/src/services/redisService': { __esModule: true, default: redis },
  };
  const app = express();
  app.set('trust proxy', 1);
  app.use('/pay/webhook', express.raw({ type: 'application/json', limit: '256kb' }));
  app.use(express.json());
  const pay = loadGraph('backend/src/routes/razorpay.ts', { stubs });
  app.use('/pay', pay.razorpayPublicRouter, pay.razorpayRouter);
  app.use('/rc', loadGraph('backend/src/routes/revenuecatWebhook.ts', { stubs }).default);
  app.use((err, _q, res, _n) => res.status(err.status || 500).json({ error: 'x' }));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith('https://api.razorpay.com/')) return realFetch(url, init);
    const body = JSON.parse(init.body);
    sent.push(body);
    if (upstream) return upstream(body);
    return new Response(JSON.stringify({ id: `order_${sent.length}`, amount: body.amount, currency: 'INR' }));
  };
  t.after(() => new Promise((r) => {
    globalThis.fetch = realFetch;
    server.closeAllConnections();
    server.close(r);
  }));
  const req = async (method, url, { user, body, headers = {} } = {}) => {
    const res = await realFetch(base + url, {
      method,
      headers: { 'content-type': 'application/json', ...(user ? { authorization: `Bearer ${user}` } : {}), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, text, json, headers: res.headers };
  };
  const hook = (payload, secret = SECRET, tamper = (s) => s) => {
    const raw = JSON.stringify(payload);
    return req('POST', '/pay/webhook', {
      body: tamper(raw),
      headers: { 'x-razorpay-signature': crypto.createHmac('sha256', secret).update(raw).digest('hex') },
    });
  };
  const rpcs = (name) => sb.calls.filter((c) => c.op === 'rpc' && c.name === name).map((c) => c.args);
  return { req, hook, sb, sent, rpcs, stubs };
}
const order = (extra = {}) => ({ order_id: 'order_A', user_id: U(1), plan: 'yearly', amount_paise: 99900, status: 'created', environment: 'live', ...extra });
const captured = (extra = {}, event = 'payment.captured') => ({
  event, created_at: Math.floor(Date.now() / 1000),
  payload: { payment: { entity: { id: 'pay_A', order_id: 'order_A', amount: 99900, currency: 'INR', status: 'captured', notes: [], ...extra } } },
});

test('T-176: exact prices, client amount ignored, sign-in needed, 10 a minute', async (t) => {
  useEnv(t, LIVE);
  const s = await start(t);
  for (const [plan, paise] of [['trip_3d', 7900], ['trip_1w', 14900], ['monthly', 24900], ['yearly', 99900]]) {
    const r = await s.req('POST', '/pay/order', { user: U(1), body: { plan, amount: 1, amountPaise: 1 } });
    assert.equal(r.status, 200);
    assert.equal(r.json.amountPaise, paise);
    assert.equal(s.sent.at(-1).amount, paise);
    assert.ok(!r.text.includes('KEY_SECRET'));
  }
  assert.equal((await s.req('POST', '/pay/order', { user: U(2), body: { plan: 'constructor' } })).status, 400);
  assert.equal((await s.req('POST', '/pay/order', { body: { plan: 'yearly' } })).status, 401);
  let last;
  for (let i = 0; i < 7; i++) last = await s.req('POST', '/pay/order', { user: U(1), body: { plan: 'yearly' } });
  assert.equal(last.status, 429);
});

test('T-177: any missing setting stops orders and checkout; the switch still grants paid orders', async (t) => {
  const set = useEnv(t, LIVE);
  const s = await start(t, { tables: { razorpay_orders: [order()] } });
  for (const [env, code] of [
    [{ ...LIVE, RAZORPAY_ORDERS_ENABLED: 'false' }, 'ORDERS_DISABLED'],
    ...Object.keys(LIVE).map((k) => [{ ...LIVE, [k]: undefined }, 'PAYMENTS_NOT_CONFIGURED']),
  ]) {
    set(env);
    const r = await s.req('POST', '/pay/order', { user: U(1), body: { plan: 'yearly' } });
    assert.equal(r.status, 503);
    assert.equal(r.json.code, code);
    const page = await s.req('GET', '/pay/checkout?order_id=order_A');
    assert.equal(page.status, 503);
    assert.ok(!page.text.includes('checkout.js'));
  }
  assert.equal(s.sent.length, 0);
  set({ ...LIVE, RAZORPAY_ORDERS_ENABLED: 'false' });
  assert.equal((await s.hook(captured())).json.result, 'granted');
});

test('T-178: a provider or database failure never hands out an order', async (t) => {
  useEnv(t, LIVE);
  const answers = [
    () => { throw Object.assign(new Error('t'), { name: 'TimeoutError' }); },
    () => new Response('{}', { status: 500 }),
    () => new Response('not json'),
    () => new Response(JSON.stringify({ id: 'order_1', amount: 1 })),
    () => new Response(JSON.stringify({ id: '<x>', amount: 99900 })),
  ];
  const s = await start(t, { upstream: () => answers.shift()() });
  for (let i = 0; i < 5; i++) {
    const r = await s.req('POST', '/pay/order', { user: U(1), body: { plan: 'yearly' } });
    assert.equal(r.status, 502);
    assert.equal(r.json.orderId, undefined);
  }
  const d = await start(t, { hooks: { before: (c) => (c.op === 'insert' ? { error: { message: 'down' } } : null) } });
  const r = await d.req('POST', '/pay/order', { user: U(2), body: { plan: 'yearly' } });
  assert.equal(r.status, 500);
  assert.equal(r.json.orderId, undefined);
});

test('T-179: the checkout page refuses paid, refunded, unknown and altered orders and cannot be framed', async (t) => {
  useEnv(t, LIVE);
  const s = await start(t, { tables: { razorpay_orders: [
    order(), order({ order_id: 'order_P', status: 'paid' }), order({ order_id: 'order_R', status: 'refunded' }), order({ order_id: 'order_M', amount_paise: 1 }),
  ] } });
  const page = (id) => s.req('GET', `/pay/checkout?order_id=${encodeURIComponent(id)}&amount=1`);
  const ok = await page('order_A');
  assert.equal(ok.status, 200);
  assert.match(ok.text, /amount: 99900/);
  assert.match(ok.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(ok.headers.get('x-frame-options'), 'DENY');
  for (const id of ['order_P', 'order_R', 'order_M', 'order_Z', '"><script>']) {
    assert.ok(!(await page(id)).text.includes('checkout.js'), id);
  }
  assert.equal(s.sb.calls.filter((c) => c.op === 'rpc').length, 0, 'opening the page grants nothing');
});

test('T-180: an order made with the other key set is refused at checkout', async (t) => {
  const set = useEnv(t, TEST);
  const s = await start(t);
  const made = await s.req('POST', '/pay/order', { user: U(1), body: { plan: 'yearly' } });
  assert.equal(s.sb.tables.razorpay_orders[0].environment, 'test');
  assert.ok((await s.req('GET', made.json.checkoutPath.replace('/api/payments/razorpay', '/pay'))).text.includes('checkout.js'));
  set(LIVE);
  const wrong = await s.req('GET', made.json.checkoutPath.replace('/api/payments/razorpay', '/pay'));
  assert.equal(wrong.status, 409);
  assert.ok(!wrong.text.includes('checkout.js'));
  assert.match(wrong.text, /Nothing was charged/);
  const live = await s.req('POST', '/pay/order', { user: U(1), body: { plan: 'yearly' } });
  set(TEST);
  assert.equal((await s.req('GET', live.json.checkoutPath.replace('/api/payments/razorpay', '/pay'))).status, 409);
});

test('T-181: only the exact signed bytes are accepted', async (t) => {
  const set = useEnv(t, LIVE);
  const s = await start(t, { tables: { razorpay_orders: [order()] } });
  assert.equal((await s.hook(captured(), 'other')).status, 401);
  assert.equal((await s.hook(captured(), SECRET, (r) => `${r} `)).status, 401);
  assert.equal((await s.req('POST', '/pay/webhook', { body: '{}' })).status, 401);
  assert.equal((await s.req('POST', '/pay/webhook', { body: 'x', headers: { 'content-type': 'text/plain' } })).status, 400);
  assert.equal((await s.hook({ pad: 'x'.repeat(300 * 1024) })).status, 413);
  set({ ...LIVE, RAZORPAY_WEBHOOK_SECRET: undefined });
  assert.equal((await s.hook(captured())).status, 503);
  assert.equal(s.rpcs('apply_razorpay_payment').length, 0);
  assert.match(readSrc('backend/src/app.ts'), /razorpay\/webhook',\n\s*express\.raw\(\{ type: 'application\/json', limit: '256kb' \}\)/);
});

test('T-182: a payment grants only the user and plan of our own order', async (t) => {
  useEnv(t, LIVE);
  const s = await start(t, { tables: { razorpay_orders: [order()] } });
  for (const bad of [
    { order_id: 'order_Z' }, { amount: 99899 }, { amount: 99901 }, { amount: '99900' }, { currency: 'USD' },
    { status: 'authorized' }, { id: 'x' }, { notes: { user_id: U(2) } }, { notes: { plan: 'trip_3d' } },
  ]) assert.equal((await s.hook(captured(bad))).json.ignored, true, JSON.stringify(bad));
  assert.equal(s.rpcs('apply_razorpay_payment').length, 0);
  await s.hook(captured());
  assert.equal(s.rpcs('apply_razorpay_payment')[0].p_user_id, U(1));
});

test('Critical/T-186: test or live comes from our order, never from the payer or the current key', async (t) => {
  const set = useEnv(t, TEST);
  const s = await start(t, { tables: { razorpay_orders: [
    order({ environment: 'test' }), order({ order_id: 'order_L' }), order({ order_id: 'order_N', environment: null }),
  ] } });
  const env = async (extra, event) => {
    await s.hook(captured(extra, event));
    return s.rpcs('apply_razorpay_payment').at(-1).p_environment;
  };
  assert.equal(await env({ notes: { env: 'live' } }), 'test', 'payer writes live');
  set(LIVE);
  assert.equal(await env({ notes: [] }), 'test', 'late test payment after the switch');
  assert.equal(await env({ notes: [] }, 'order.paid'), 'test');
  assert.equal(await env({ order_id: 'order_N' }), 'test', 'unmarked order never counts as live');
  assert.equal(await env({ order_id: 'order_L', notes: { env: 'test' } }), 'live');
  const far = captured({ order_id: 'order_L' });
  far.created_at += 86400;
  await s.hook(far);
  assert.ok(s.rpcs('apply_razorpay_payment').at(-1).p_event_at_ms <= Date.now() + 5 * 60000);
});

test('T-187: status shows only your own orders and never grants', async (t) => {
  useEnv(t, LIVE);
  const s = await start(t, { tables: {
    razorpay_orders: [order({ status: 'paid' })],
    razorpay_payments: [{ payment_id: 'pay_F', order_id: 'order_A', status: 'failed' }],
  } });
  const mine = await s.req('GET', '/pay/status?order_id=order_A', { user: U(1) });
  assert.deepEqual([mine.json.orderStatus, mine.json.isPro], ['paid', false]);
  const other = await s.req('GET', '/pay/status?order_id=order_A', { user: U(2) });
  const none = await s.req('GET', '/pay/status?order_id=order_Q', { user: U(2) });
  assert.deepEqual([other.status, other.text], [none.status, none.text]);
  assert.equal(s.sb.calls.filter((c) => c.op === 'rpc').length, 0);
});

// ── Group Pro ───────────────────────────────────────────────────────
const S = '11111111-1111-4111-8111-111111111111';
const session = (extra = {}) => ({ id: S, creator_id: U(1), partner_id: U(2), status: 'active', max_participants: 5, max_expires_at: new Date(Date.now() + DAY).toISOString(), ...extra });
const members = (...ns) => ns.map((n, i) => ({ session_id: S, user_id: U(n), role: n === 1 ? 'host' : 'member', color_index: i, joined_at: '2026-12-28T00:00:00Z' }));
const pro = (n, ms = 30 * DAY, extra = {}) => ({ user_id: U(n), is_pro: true, expires_at_ms: Date.now() + ms, environment: 'live', ...extra });
async function access(t, tables, hooks) {
  useEnv(t, LIVE);
  const s = await start(t, { tables, hooks });
  return { ...s, api: loadGraph('backend/src/services/proAccess.ts', { stubs: s.stubs }) };
}

test('T-188: any one of five members covers all, at most 48 hours, never an ended drive', async (t) => {
  for (const payer of [1, 2, 3, 4, 5]) {
    const { api } = await access(t, { pro_entitlements: [pro(payer)], session_participants: members(1, 2, 3, 4, 5) });
    for (const who of [1, 2, 3, 4, 5]) {
      const g = await api.sessionProGrant(session(), U(who));
      assert.equal(g.granted, true);
      assert.ok(g.expiresAtMs <= Date.now() + 48 * 3600000 + 1000);
    }
    assert.equal((await api.sessionProGrant(session({ status: 'ended' }), U(2))).granted, false);
  }
});

test('T-188 (S18): someone not on the roster gets nothing, even with their own Pro', async (t) => {
  const { api } = await access(t, { pro_entitlements: [pro(3), pro(9)], session_participants: members(1, 2, 3) });
  assert.equal((await api.sessionProGrant(session(), U(8), Date.now(), [U(1), U(2), U(3)])).granted, false);
  assert.equal((await api.sessionProGrant(session(), U(9), Date.now(), [U(1), U(2), U(3)])).granted, false);
  assert.equal((await api.sessionProGrant(session(), U(2), Date.now(), [U(1), U(2), U(3)])).granted, true);
});

test('T-188: cover stays when the payer leaves, and ends when the payer is refunded', async (t) => {
  const { api, sb } = await access(t, { pro_entitlements: [pro(3)], session_participants: members(1, 2, 3) });
  await api.recordProGraceOnLeave({ sessionId: S, leaverUserId: U(3), sessionMaxExpiresAtMs: Date.now() + DAY });
  sb.tables.session_participants = members(1, 2);
  assert.equal((await api.sessionProGrant(session(), U(2))).source, 'grace');
  sb.tables.pro_entitlements = [{ ...pro(3), is_pro: false, expires_at_ms: null }];
  api.invalidateProCache(U(3));
  assert.equal((await api.sessionProGrant(session(), U(2))).granted, false);
});

test('T-188: a new payer replaces the saved one; five phones checking write once', async (t) => {
  const { api, sb } = await access(t, { pro_entitlements: [pro(3), pro(2, DAY / 2)], session_participants: members(1, 2, 3, 4, 5) });
  for (const who of [1, 2, 3, 4, 5]) {
    await api.sessionProGrant(session({ max_expires_at: null }), U(who));
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(sb.calls.filter((c) => c.table === 'session_pro_grace' && c.op === 'upsert').length, 1);
  await api.recordProGraceOnLeave({ sessionId: S, leaverUserId: U(2) });
  assert.equal(sb.tables.session_pro_grace[0].payer_user_id, U(2));
});

test('T-189: old ended drives never hide the live one', async (t) => {
  const old = Array.from({ length: 12 }, (_, i) => `22222222-2222-4222-8222-${String(i).padStart(12, '0')}`);
  const { api, sb } = await access(t, {
    pro_entitlements: [pro(1)],
    session_participants: [
      ...old.map((id, i) => ({ session_id: id, user_id: U(5), role: 'member', color_index: 1, joined_at: `2026-11-${10 + i}T00:00:00Z` })),
      ...members(1, 2, 5),
    ],
    sessions: [...old.map((id) => session({ id, status: 'ended' })), session()],
  });
  assert.ok(sb.realOrder, 'the fake must sort and cut like the database');
  assert.equal(await api.userHasProAccess(U(5)), true);
});

// ── Play webhook ────────────────────────────────────────────────────
const RC = { ...LIVE, REVENUECAT_WEBHOOK_SECRET: 'rc', NODE_ENV: 'production' };
const rcEvent = (e) => ({ body: { event: { id: 'e1', type: 'RENEWAL', app_user_id: U(1), entitlement_ids: ['pro'], expiration_at_ms: Date.now() + DAY, event_timestamp_ms: Date.now(), environment: 'PRODUCTION', ...e } }, headers: { authorization: 'Bearer rc' } });

test('T-192: Play webhook refuses bad secrets and ignores sandbox, unknown, non-Pro and anonymous', async (t) => {
  const set = useEnv(t, RC);
  const s = await start(t);
  const post = (r) => s.req('POST', '/rc/revenuecat-webhook', r);
  assert.equal((await post({ ...rcEvent({}), headers: { authorization: 'no' } })).status, 401);
  for (const e of [{ environment: 'SANDBOX' }, { type: 'TEST' }, { entitlement_ids: ['x'] }, { entitlement_ids: null }, { app_user_id: '$RCAnonymousID:1' }, { expiration_at_ms: Date.now() + 3 * 366 * DAY }]) {
    assert.equal((await post(rcEvent(e))).json.ignored, true, JSON.stringify(e));
  }
  assert.equal(s.rpcs('apply_pro_entitlement').length, 0);
  await post(rcEvent({ expiration_at_ms: null }));
  await post(rcEvent({ expiration_at_ms: Date.now() - 1 }));
  assert.ok(s.rpcs('apply_pro_entitlement').every((a) => a.p_is_pro === false));
  set({ ...RC, REVENUECAT_WEBHOOK_SECRET: undefined });
  assert.equal((await post(rcEvent({}))).status, 503);
});

test('T-192: a transfer that fails half way keeps the purchase, and moves only Play days', async (t) => {
  useEnv(t, RC);
  const rcExpiry = Date.now() + 10 * DAY;
  const tables = {
    pro_entitlements: [pro(1, 40 * DAY)], // includes 30 Razorpay days
    pro_rail_state: [{ user_id: U(1), rc_expires_at_ms: rcExpiry }],
  };
  let fail = true;
  const s = await start(t, { tables, rpc: { apply_pro_entitlement: async (a) => {
    if (a.p_user_id === U(2) && fail) return { data: null, error: { message: 'down' } };
    if (a.p_user_id === U(1)) tables.pro_rail_state[0].rc_expires_at_ms = null;
    return { data: null, error: null };
  } } });
  // Real transfer events carry no entitlement list or user id.
  const event = rcEvent({ type: 'TRANSFER', app_user_id: undefined, entitlement_ids: undefined, expiration_at_ms: undefined, transferred_from: [U(1)], transferred_to: [U(2)] });
  assert.equal((await s.req('POST', '/rc/revenuecat-webhook', event)).status, 500);
  fail = false;
  assert.equal((await s.req('POST', '/rc/revenuecat-webhook', event)).status, 200);
  const given = s.rpcs('apply_pro_entitlement').filter((a) => a.p_user_id === U(2)).at(-1);
  assert.deepEqual([given.p_is_pro, given.p_expires_at_ms], [true, rcExpiry]);
  assert.equal(s.rpcs('apply_pro_entitlement').at(-1).p_user_id, U(1), 'taken from the old account last');
});
