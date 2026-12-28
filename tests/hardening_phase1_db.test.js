// Hardening pass, Phase 1: the real RPCs, grants, RLS and races
// (T-016..T-020, T-023, T-024, T-029..T-035, T-037, T-038).
// Runs against a local throwaway Postgres only; skipped without one.
const test = require('node:test');
const assert = require('node:assert/strict');
const { run, skip } = require('./helpers/pg');
const { readSrc } = require('./helpers/harness');

const DB = `pd_t_${process.pid}`;
const S = '11111111-1111-4111-8111-111111111111';
const U = (n) => `00000000-0000-4000-8000-00000000000${n}`;
const q = (sql) => run(DB, sql);
const j = async (sql) => JSON.parse(await q(sql));
const names = Array.from({ length: 9 }, (_, i) => `('${U(i)}','U${i}')`).join(',');

const ids = Array.from({ length: 9 }, (_, i) => `('${U(i)}')`).join(',');

const seed = (max = 5, members = 5, status = 'active') => q(`
  delete from session_locations; delete from session_participants; delete from sessions; delete from users; delete from auth.users;
  insert into auth.users(id) values ${ids};
  insert into users(id, display_name) values ${names};
  insert into sessions(id, code, status, creator_id, partner_id, max_participants, activated_at, lease_expires_at, max_expires_at)
  values ('${S}','ABC234','${status}','${U(0)}',${members > 1 ? `'${U(1)}'` : 'null'},${max}, now(), now()+interval '6h', now()+interval '24h');
  insert into session_participants(session_id,user_id,role,color_index,joined_at)
  select '${S}', ('00000000-0000-4000-8000-00000000000'||i)::uuid, case when i=0 then 'host' else 'member' end, i, now()+ i*interval '1ms'
  from generate_series(0, ${members - 1}) i;`);
const roster = () => q(`select string_agg(right(user_id::text,1), ',' order by joined_at) from session_participants where session_id='${S}'`);

test('Phase 1 database contracts', { skip }, async (t) => {
  await run('postgres', `create database ${DB} template ${process.env.PD_TEST_PG_TEMPLATE || 'pd_template'}`);
  try {
    if (!process.env.PD_TEST_WITHOUT_HEAL_LOCK) {
      await q(readSrc('supabase/migrations/20261228_heal_roster_lock.sql'));
    }
    const joinSig = await q(`select pg_get_function_identity_arguments(oid) from pg_proc where proname='join_session_by_code'`);
    const joinArgs = joinSig.split(',').map((a) => a.trim().split(' ')[0]);
    const join = (n, code = 'ABC234') => {
      const given = { p_code: `'${code}'`, p_user_id: `'${U(n)}'`, p_display_name: `'U${n}'`, p_supports_group: 'true' };
      return `select join_session_by_code(${joinArgs.filter((a) => a in given).map((a) => `${a} => ${given[a]}`).join(', ')})`;
    };

    await t.test('T-017: 5 parallel joiners for 4 seats — one refused, colours unique', async () => {
      await seed(5, 1);
      const res = await Promise.all([1, 2, 3, 4, 5].map((n) => j(join(n))));
      assert.equal(res.filter((r) => r.success).length, 4, JSON.stringify(res));
      assert.equal(await q(`select count(*)||'/'||count(distinct color_index) from session_participants where session_id='${S}'`), '5/5');
    });

    await t.test('T-018: a member rejoins a full, locked drive without a second seat', async () => {
      await seed(3, 3);
      await q(`update sessions set joins_locked = true`);
      assert.equal((await j(join(2))).success, true);
      assert.equal((await j(join(6))).success, false);
      assert.equal(await roster(), '0,1,2');
    });

    await t.test('T-204: an old app still pairs up, and is refused only by a group drive', async () => {
      const old = (n) => join(n).replace('p_supports_group => true', 'p_supports_group => false');
      await seed(2, 1);
      assert.equal((await j(old(1))).success, true);
      await seed(5, 1);
      assert.equal((await j(old(1))).code, 'UPDATE_REQUIRED');
      assert.equal(await roster(), '0');
    });

    await t.test('T-031: host and a member leaving together leave one consistent host', async () => {
      for (let i = 0; i < 5; i++) {
        await seed(5, 4);
        await Promise.all([0, 1].map((n) => q(`select leave_session('${S}','${U(n)}')`)));
        assert.equal(await roster(), '2,3');
        assert.equal(await q(`select right(creator_id::text,1)||(select count(*) from session_participants where role='host') from sessions`), '21');
      }
    });

    await t.test('T-032: everyone leaving at once ends the drive and deletes every position', async () => {
      await seed(5, 5);
      await q(`insert into session_locations(session_id,user_id,latitude,longitude) select session_id,user_id,1,1 from session_participants`);
      await Promise.all([0, 1, 2, 3, 4].map((n) => q(`select leave_session('${S}','${U(n)}')`)));
      assert.equal(await q('select status from sessions'), 'ended');
      assert.equal(await q('select count(*) from session_locations'), '0');
    });

    await t.test('T-033: end is host-only in a group, either driver in a pair', async () => {
      await seed(5, 3);
      assert.equal((await j(`select end_session_for_all('${S}','${U(1)}')`)).code, 'NOT_HOST');
      assert.equal((await j(`select end_session_for_all('${S}','${U(7)}')`)).code, 'NOT_PARTICIPANT');
      await seed(2, 2);
      assert.equal((await j(`select end_session_for_all('${S}','${U(1)}')`)).success, true);
    });

    await t.test('T-023: join racing a code rotation gets in on the old code or is refused', async () => {
      for (let i = 0; i < 5; i++) {
        await seed(5, 1);
        const [r] = await Promise.all([j(join(1)), q(`select rotate_session_code('${S}','${U(0)}','XYZ789')`)]);
        assert.equal(await roster(), r.success ? '0,1' : '0');
        assert.equal((await j(join(2))).success, false, 'old code is dead');
      }
    });

    await t.test('T-024 S3: heal started while a leave is in progress cannot restore the leaver', async () => {
      for (const leaver of [0, 1]) {
        await seed(5, 3);
        const leaving = q(`begin; select leave_session('${S}','${U(leaver)}'); select pg_sleep(0.6); commit;`);
        await new Promise((r) => setTimeout(r, 250));
        await q(`select heal_session_roster('${S}')`);
        await leaving;
        assert.equal(await roster(), leaver === 0 ? '1,2' : '0,2');
      }
    });

    await t.test('T-012 S26: an ended drive still holds its code (23505 the routes must retry)', async () => {
      await seed(5, 1, 'ended');
      await assert.rejects(q(`insert into sessions(code,creator_id,status) values ('ABC234','${U(3)}','waiting')`), /duplicate key/);
    });

    await t.test('T-038: session RPCs are not callable by app clients', async () => {
      const open = await q(`select string_agg(p.proname||':'||r.rolname, ',') from pg_proc p
        join pg_namespace n on n.oid=p.pronamespace and n.nspname='public'
        cross join (select rolname from pg_roles where rolname in ('anon','authenticated')) r
        where p.proname in ('join_session_by_code','leave_session','end_session_for_all','set_joins_locked',
          'rotate_session_code','heal_session_roster','session_roster_jsonb')
        and has_function_privilege(r.rolname, p.oid, 'execute')`);
      assert.equal(open, '');
    });

    await t.test('T-037: positions are readable by live members only, writable only as yourself', async () => {
      await seed(5, 3);
      await q(`insert into session_locations(session_id,user_id,latitude,longitude) values ('${S}','${U(0)}',1,1)`);
      const as = (n, sql) => q(`begin; set local role authenticated; select set_config('request.jwt.claim.sub','${U(n)}',true);
        ${sql}; commit;`);
      const count = async (n) => (await as(n, 'select count(*) from session_locations')).split('\n').pop();
      assert.equal(await count(2), '1', 'third member sees the host');
      assert.equal(await count(7), '0', 'outsider sees nothing');
      const write = (n, owner) => as(n, `insert into session_locations(session_id,user_id,latitude,longitude) values ('${S}','${U(owner)}',2,2)`);
      await write(2, 2);
      await assert.rejects(write(2, 1), /row-level security|permission denied/);
      await assert.rejects(write(7, 7), /row-level security|permission denied/);
      await q(`update sessions set status='ended'`);
      assert.equal(await count(2), '0', 'nothing readable after the drive ends');
      await assert.rejects(write(1, 1), /row-level security|permission denied/);
    });
  } finally {
    await run('postgres', `drop database if exists ${DB}`);
  }
});
