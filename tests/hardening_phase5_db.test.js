// Hardening pass, Phase 5: money in the real database functions
// (T-183 to T-186). Local throwaway only. Test and live Razorpay
// days and Play days must never eat, extend or hide each other.
const test = require('node:test');
const assert = require('node:assert/strict');
const { run, skip } = require('./helpers/pg');
const { readSrc } = require('./helpers/harness');

const DB = `pd_t5_${process.pid}`;
const DAY = 86400000;
const q = (sql) => run(DB, sql);
const PRICE = { trip_3d: [7900, 3], trip_1w: [14900, 7], monthly: [24900, 30], yearly: [99900, 365] };
let n = 0;
const user = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
const hasEnv = () => q(`select count(*) from information_schema.columns where table_name='razorpay_orders' and column_name='environment'`);

async function order(u, plan, env, id = `order_${++n}`) {
  const col = (await hasEnv()) === '1';
  await q(`insert into razorpay_orders(order_id,user_id,plan,amount_paise${col ? ',environment' : ''}) values('${id}','${u}','${plan}',${PRICE[plan][0]}${col ? `,'${env}'` : ''})`);
  return id;
}
const capture = (pay, ord, u, plan, env, now = Date.now()) => q(
  `select apply_razorpay_payment('${pay}','${ord}','${u}','${plan}',${PRICE[plan][0]},${PRICE[plan][1] * DAY},${now},${now},'${env}')`);
async function buy(u, plan, env = 'live', now = Date.now()) {
  const pay = `pay_${++n}`;
  assert.equal(await capture(pay, await order(u, plan, env), u, plan, env, now), 'granted');
  return pay;
}
const refund = (pay, plan, amount, now = Date.now(), id = `rfnd_${++n}`) => q(
  `select apply_razorpay_refund('${id}','${pay}',${amount},${Math.round(PRICE[plan][1] * DAY * Math.min(1, amount / PRICE[plan][0]))},${now},${now})`);
const play = (u, isPro, expires, at = Date.now(), id = `rc_${++n}`) => q(
  `select apply_pro_entitlement('${u}',${isPro},${expires ?? 'null'},'p','NORMAL','X','PRODUCTION',${at},'${id}')`);
const row = async (u) => JSON.parse((await q(`select to_jsonb(p) from pro_entitlements p where user_id='${u}'`)) || 'null');
/** Days of Pro left as the live-key reader sees them. */
async function liveDays(u, now = Date.now()) {
  const r = await row(u);
  if (!r || !r.is_pro || r.environment === 'test' || !(r.expires_at_ms > now)) return 0;
  return Math.round(((r.expires_at_ms - now) / DAY) * 100) / 100;
}

test('Phase 5 money', { skip }, async (t) => {
  await run('postgres', `create database ${DB} template ${process.env.PD_TEST_PG_TEMPLATE || 'pd_template'}`);
  try {
    if (!(await q(`select to_regclass('public.razorpay_orders')`))) {
      for (const m of ['20261219_pro_entitlements', '20261222_pro_entitlement_hardening', '20261222_razorpay_payments']) {
        await q(readSrc(`supabase/migrations/${m}.sql`));
      }
    }
    await q(readSrc('supabase/migrations/20261223_razorpay_env_isolation.sql'));

    // Rows as they exist today, all from test mode, one of them
    // labelled live by the payer.
    const old = user();
    const forged = user();
    const playUser = user();
    const oldPay = `pay_${++n}`;
    const t0 = Date.now();
    await capture(oldPay, await order(old, 'monthly', 'test'), old, 'monthly', 'test', t0 - 10 * DAY);
    await capture(`pay_${++n}`, await order(forged, 'yearly', 'test'), forged, 'yearly', 'live', t0);
    await play(playUser, true, t0 + 90 * DAY);

    if (!process.env.PD_RED) {
      const sql = readSrc('supabase/migrations/20261228_razorpay_rails.sql');
      await q(sql);
      await q(sql); // safe to run twice
    }

    await t.test('Critical: today\'s test payments, also one the payer labelled live, end at launch', async () => {
      assert.equal(await liveDays(forged), 0);
      assert.equal((await row(old)).environment, 'test');
      assert.ok(Math.abs((await row(old)).expires_at_ms - (t0 + 20 * DAY)) < 5000, 'days kept in test mode');
      assert.equal(await liveDays(playUser, t0), 90);
      await refund(oldPay, 'monthly', 24900);
      assert.equal((await row(old)).is_pro, false);
    });

    await t.test('Critical: the payer cannot turn a test order into live days', async () => {
      const u = user();
      const o = await order(u, 'yearly', 'test');
      await capture(`pay_${++n}`, o, u, 'yearly', 'live');
      assert.equal(await liveDays(u), 0);
    });

    await t.test('running the migration again after launch keeps paid orders live', { skip: Boolean(process.env.PD_RED) }, async () => {
      const u = user();
      await buy(u, 'monthly');
      await q(readSrc('supabase/migrations/20261228_razorpay_rails.sql'));
      assert.ok(Math.abs((await liveDays(u)) - 30) < 0.01);
    });

    await t.test('T-183: double delivery, at once and replayed, grants once', async () => {
      const u = user();
      const o = await order(u, 'trip_3d', 'live');
      const all = await Promise.all(Array.from({ length: 6 }, () => capture('pay_dup', o, u, 'trip_3d', 'live')));
      all.push(await capture('pay_dup', o, u, 'trip_3d', 'live'));
      assert.deepEqual(all.filter((r) => r === 'granted').length, 1);
      assert.ok(Math.abs((await liveDays(u)) - 3) < 0.01);
    });

    await t.test('T-184: two plans at once both count; a lapsed plan starts from now', async () => {
      const u = user();
      const [a, b] = [await order(u, 'trip_3d', 'live'), await order(u, 'monthly', 'live')];
      await Promise.all([capture('pay_c1', a, u, 'trip_3d', 'live'), capture('pay_c2', b, u, 'monthly', 'live')]);
      assert.ok(Math.abs((await liveDays(u)) - 33) < 0.01);
      const v = user();
      await buy(v, 'trip_3d', 'live', t0 - 20 * DAY);
      await buy(v, 'trip_1w', 'live');
      assert.ok(Math.abs((await liveDays(v)) - 7) < 0.01);
    });

    await t.test('T-185: grants and refunds at the same time do not deadlock', async () => {
      const u = user();
      const pays = [];
      for (let i = 0; i < 4; i++) pays.push(await buy(u, 'trip_3d'));
      const orders = await Promise.all([1, 2, 3, 4].map(() => order(u, 'trip_1w', 'live')));
      await Promise.all([
        ...pays.map((p) => refund(p, 'trip_3d', 7900)),
        ...orders.map((o, i) => capture(`pay_x${i}`, o, u, 'trip_1w', 'live')),
      ]);
      assert.ok(Math.abs((await liveDays(u)) - 28) < 0.01, String(await liveDays(u)));
    });

    await t.test('T-185: full, partial, repeated and over-refund', async () => {
      const u = user();
      const p = await buy(u, 'monthly');
      await refund(p, 'monthly', 12450, Date.now(), 'rfnd_half');
      await refund(p, 'monthly', 12450, Date.now(), 'rfnd_half');
      assert.ok(Math.abs((await liveDays(u)) - 15) < 0.01);
      const q2 = await buy(u, 'trip_1w');
      await refund(p, 'monthly', 24900);
      assert.ok(Math.abs((await liveDays(u)) - 7) < 0.01, 'over-refund stops at that payment');
      await refund(q2, 'trip_1w', 14900);
      assert.equal(await liveDays(u), 0);
    });

    await t.test('T-185: refunding a used-up purchase leaves the later one alone', async () => {
      const u = user();
      const a = await buy(u, 'trip_3d', 'live', t0 - 20 * DAY);
      await buy(u, 'monthly', 'live');
      await refund(a, 'trip_3d', 7900);
      assert.ok(Math.abs((await liveDays(u)) - 30) < 0.01, String(await liveDays(u)));
    });

    await t.test('T-185: a refund that arrives before the payment counts by its size', async () => {
      const u = user();
      const o = await order(u, 'monthly', 'live');
      await refund('pay_early', 'monthly', 2490);
      await capture('pay_early', o, u, 'monthly', 'live');
      assert.ok(Math.abs((await liveDays(u)) - 27) < 0.01, String(await liveDays(u)));
      const v = user();
      const ov = await order(v, 'monthly', 'live');
      await refund('pay_early2', 'monthly', 24900);
      assert.equal(await capture('pay_early2', ov, v, 'monthly', 'live'), 'refunded');
      assert.equal(await liveDays(v), 0);
    });

    await t.test('T-185/T-186 (S16): a test payment or its refund never touches paid days', async () => {
      const u = user();
      await buy(u, 'monthly', 'live');
      const testPay = await buy(u, 'trip_1w', 'test');
      assert.ok(Math.abs((await liveDays(u)) - 30) < 0.01, 'still paid after a late test webhook');
      await refund(testPay, 'trip_1w', 14900);
      assert.ok(Math.abs((await liveDays(u)) - 30) < 0.01, 'test refund');
      const v = user();
      await buy(v, 'yearly', 'test');
      await buy(v, 'monthly', 'live');
      assert.ok(Math.abs((await liveDays(v)) - 30) < 0.01, 'live never stacks on test');
    });

    await t.test('T-185 (S16): Play and Razorpay purchases never eat each other', async () => {
      const u = user();
      await buy(u, 'monthly');
      await play(u, true, t0 + 100 * DAY);
      assert.ok(Math.abs((await liveDays(u, t0)) - 130) < 0.01, String(await liveDays(u, t0)));
      await play(u, false, null, Date.now() + 5);
      assert.ok(Math.abs((await liveDays(u)) - 30) < 0.01, 'Play refund keeps Razorpay days');

      const v = user();
      await play(v, true, t0 + 365 * DAY);
      const p = await buy(v, 'trip_3d');
      await play(v, false, null, Date.now() + 5);
      assert.ok(Math.abs((await liveDays(v)) - 3) < 0.01, 'a refunded Play year is not kept for the price of 3 days');
      await play(v, true, t0 + 50 * DAY, Date.now() + 10);
      await refund(p, 'trip_3d', 7900);
      assert.ok(Math.abs((await liveDays(v, t0)) - 50) < 0.01);
    });

    await t.test('T-192: old, repeated and late Play events', async () => {
      const u = user();
      const at = Date.now() - 60000;
      await play(u, true, t0 + 30 * DAY, at, 'rc_a');
      await buy(u, 'trip_3d');
      await play(u, true, t0 + 60 * DAY, at + 1000, 'rc_b'); // older than the Razorpay event
      assert.ok(Math.abs((await liveDays(u, t0)) - 63) < 0.01, String(await liveDays(u, t0)));
      await play(u, false, null, at + 1000, 'rc_b');
      await play(u, false, null, at, 'rc_old');
      assert.ok(Math.abs((await liveDays(u, t0)) - 63) < 0.01);
    });

    await t.test('clients cannot run the money functions or read the tables', async () => {
      const u = user();
      for (const role of ['anon', 'authenticated']) {
        await assert.rejects(q(`set role ${role}; select apply_pro_entitlement('${u}',true,${t0 + DAY},'p','N','X','PRODUCTION',${t0},'z')`), /permission denied/);
        if (!process.env.PD_RED) {
          await assert.rejects(q(`set role ${role}; select pro_settle('${u}',${t0})`), /permission denied/);
          const seen = await q(`set role ${role}; select count(*) from pro_rail_state`).catch(() => '0');
          assert.equal(seen, '0');
        }
      }
    });
  } finally {
    await run('postgres', `drop database if exists ${DB} with (force)`);
  }
});
