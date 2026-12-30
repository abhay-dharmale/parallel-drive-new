// The two 20261230 migrations, run for real on a local throwaway
// Postgres (opt-in, see helpers/pg.js): host handover, clean-up
// clock, re-runs and who may call them.
const test = require('node:test');
const assert = require('node:assert/strict');
const { run, skip } = require('./helpers/pg');
const { readSrc } = require('./helpers/harness');

const DB = `pd_t1230_${process.pid}`;
const S = '11111111-1111-4111-8111-111111111111';
const U = (n) => `00000000-0000-4000-8000-00000000000${n}`;
const q = (sql) => run(DB, sql);
const HANDOVER = 'supabase/migrations/20261230_host_handover_prefer_online.sql';
const CLEANUP = 'supabase/migrations/20261230_cleanup_count_from_activation.sql';

// seen: minutes since each driver's last heartbeat, in join order.
const seed = (seen) => q(`
  delete from session_locations; delete from session_participants; delete from sessions; delete from users; delete from auth.users;
  insert into auth.users(id) select ('00000000-0000-4000-8000-00000000000'||i)::uuid from generate_series(0,5) i;
  insert into users(id, display_name) select id, 'U' from auth.users;
  insert into sessions(id, code, status, creator_id, partner_id, max_participants, activated_at, lease_expires_at, max_expires_at)
  values ('${S}','ABC234','active','${U(0)}','${U(1)}',5,now(),now()+interval '6h',now()+interval '24h');
  ${seen.map((min, i) => `insert into session_participants(session_id,user_id,role,color_index,joined_at,last_seen_at)
    values ('${S}','${U(i)}','${i ? 'member' : 'host'}',${i}, now() - interval '${60 - i} min', ${min === null ? 'null' : `now() - interval '${min} min'`});`).join('\n')}`);
const leave = async (n) => JSON.parse(await q(`select leave_session('${S}','${U(n)}')`));
const status = async (cols) => {
  await q(`delete from session_participants; update sessions set status='active', ended_at=null, termination_reason=null, ${cols}`);
  await q('select cleanup_expired_sessions()');
  return q('select status from sessions');
};

test('20261230 migrations on a real database', { skip }, async (t) => {
  await run('postgres', `create database ${DB} template ${process.env.PD_TEST_PG_TEMPLATE || 'pd_template'}`);
  try {
    // Twice each: a re-run must be safe.
    for (const file of [HANDOVER, CLEANUP, HANDOVER, CLEANUP]) await q(readSrc(file));

    await t.test('the wheel goes to the longest-present driver who is online', async () => {
      await seed([0, 30, 1, 0]);
      const res = await leave(0);
      assert.equal(res.newHostId, U(2));
      assert.equal(await q("select user_id from session_participants where role='host'"), U(2));
      assert.equal(await q('select creator_id from sessions'), U(2));
      assert.equal(await q('select count(*) from session_participants'), '3');
    });

    await t.test('nobody online, or never seen: longest-present, as before', async () => {
      await seed([0, 30, 20]);
      assert.equal((await leave(0)).newHostId, U(1));
      await seed([0, null, 20]);
      assert.equal((await leave(0)).newHostId, U(1));
    });

    await t.test('a member leaving moves nobody; the last one out ends the drive', async () => {
      await seed([5, 0]);
      const res = await leave(1);
      assert.equal(res.hostTransferred, false);
      assert.equal(await q('select creator_id from sessions'), U(0));
      assert.equal((await leave(0)).ended, true);
      assert.equal(await q('select status from sessions'), 'ended');
    });

    await t.test('waiting time no longer eats the 24 hours', async () => {
      await seed([0]);
      const live = "lease_expires_at=now()+interval '5h', max_expires_at=now()+interval '1h'";
      assert.equal(await status(`created_at=now()-interval '25h', activated_at=now()-interval '23h', ${live}`), 'active');
      assert.equal(await status(`created_at=now()-interval '26h', activated_at=now()-interval '25h', ${live}`), 'ended');
      assert.equal(await status(`created_at=now()-interval '25h', activated_at=null, ${live}`), 'ended');
      assert.equal(await status("created_at=now()-interval '3h', activated_at=now()-interval '3h', lease_expires_at=now()-interval '1 s', max_expires_at=now()+interval '9h'"), 'ended');
    });

    await t.test('app users cannot call either function', async () => {
      for (const role of ['anon', 'authenticated']) {
        await assert.rejects(q(`set role ${role}; select leave_session('${S}','${U(0)}')`), /permission denied/);
        await assert.rejects(q(`set role ${role}; select cleanup_expired_sessions()`), /permission denied/);
      }
    });

    await t.test('every table has row protection', async () => {
      assert.equal(await q("select string_agg(relname, ',') from pg_class where relnamespace='public'::regnamespace and relkind='r' and not relrowsecurity"), '');
    });
  } finally {
    await run('postgres', `drop database if exists ${DB} with (force)`);
  }
});
