// Hardening pass, Phase 2: route suggestion votes in the real
// database function (T-112, T-113, T-114). Local throwaway only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { run, skip } = require('./helpers/pg');
const { readSrc } = require('./helpers/harness');

const DB = `pd_t2_${process.pid}`;
const S = '11111111-1111-4111-8111-111111111111';
const S2 = '22222222-2222-4222-8222-222222222222';
const U = (n) => `00000000-0000-4000-8000-00000000000${n}`;
const q = (sql) => run(DB, sql);
const vote = async (n, decision, id = 'prop-aaaaaaaa', session = S) =>
  JSON.parse(await q(`select decide_route_proposal('${session}','${id}','${U(n)}','${decision}')`));

const seed = () => q(`
  delete from session_route_proposals; delete from session_participants; delete from sessions; delete from users; delete from auth.users;
  insert into auth.users(id) select ('00000000-0000-4000-8000-00000000000'||i)::uuid from generate_series(0,8) i;
  insert into users(id, display_name) select id, 'U' from auth.users;
  insert into sessions(id, code, status, creator_id, partner_id, max_participants, activated_at, lease_expires_at, max_expires_at, destination_version)
  values ('${S}','ABC234','active','${U(0)}','${U(1)}',5,now(),now()+interval '6h',now()+interval '24h',4),
         ('${S2}','DEF567','active','${U(7)}','${U(8)}',5,now(),now()+interval '6h',now()+interval '24h',4);
  insert into session_participants(session_id,user_id,role,color_index)
  select '${S}', ('00000000-0000-4000-8000-00000000000'||i)::uuid, case when i=0 then 'host' else 'member' end, i from generate_series(0,4) i;
  insert into session_route_proposals(id, session_id, created_by, destination_name, destination_version, status, expires_at)
  values ('prop-aaaaaaaa','${S}','${U(0)}','Airport',4,'pending',now()+interval '2 min');`);

test('Phase 2 route suggestion votes', { skip }, async (t) => {
  await run('postgres', `create database ${DB} template ${process.env.PD_TEST_PG_TEMPLATE || 'pd_template'}`);
  try {
    // Documented order: this file runs AFTER Phase 1 and 2, although
    // its name sorts first. In filename order the Phase 1 function
    // wins and the first decision binds the whole group.
    await q(readSrc('supabase/migrations/20261227_group_semantics_phase3.sql'));
    await t.test('T-114: each member counts once, the first vote stands, nothing is binding', async () => {
      await seed();
      const all = await Promise.all([vote(1, 'accepted'), vote(2, 'rejected'), vote(3, 'accepted'), vote(3, 'accepted')]);
      assert.ok(all.every((r) => r.success), JSON.stringify(all));
      const changed = await vote(2, 'accepted');
      assert.equal(changed.decision, 'rejected');
      assert.equal(await q('select count(*) from session_route_proposal_votes'), '3');
      assert.equal(await q(`select status from session_route_proposals`), 'pending');
      assert.equal(await q(`select destination_version from sessions where id='${S}'`), '4');
    });

    await t.test('T-114: proposer, outsider and another drive cannot vote', async () => {
      await seed();
      assert.equal((await vote(0, 'accepted')).code, 'SELF_DECISION');
      assert.equal((await vote(6, 'accepted')).code, 'UNAUTHORIZED');
      assert.equal((await vote(7, 'accepted', 'prop-aaaaaaaa', S2)).code, 'NOT_FOUND');
      assert.equal(await q('select count(*) from session_route_proposal_votes'), '0');
    });

    await t.test('T-112/T-113: late votes and votes for an old destination are refused', async () => {
      await seed();
      await q(`update sessions set destination_version = 5 where id='${S}'`);
      assert.equal((await vote(1, 'accepted')).code, 'DESTINATION_OBSOLETE');
      await q(`update session_route_proposals set expires_at = now() - interval '1 s'`);
      assert.equal((await vote(2, 'accepted')).code, 'EXPIRED');
      assert.equal(await q('select count(*) from session_route_proposal_votes'), '0');
    });
  } finally {
    await run('postgres', `drop database if exists ${DB} with (force)`);
  }
});
