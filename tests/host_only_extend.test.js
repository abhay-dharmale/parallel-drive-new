// S28 (Abhay 2026-12-29): extend (keep_6h) and schedule-end
// (end_1h/end_2h) are host-only at every drive size, pair
// included. end_now keeps its existing rights (group host-only,
// pair either). Real router over loopback, in-memory database.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startSessionsApi } = require('./helpers/harness');

console.error = () => {};
console.warn = () => {};
console.log = () => {};

const ID = '11111111-1111-4111-8111-111111111111';
const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();
const HOUR = 3600e3;
const member = (user_id, i) => ({
  session_id: ID, user_id, role: i ? 'member' : 'host', color_index: i,
  joined_at: iso(-HOUR + i), last_seen_at: iso(),
});
const world = (over = {}, extra = {}) => ({
  tables: {
    sessions: [{
      id: ID, code: 'ABC234', status: 'active', creator_id: 'host', partner_id: 'm1',
      max_participants: 5, joins_locked: false, created_at: iso(-HOUR), activated_at: iso(-HOUR),
      lease_expires_at: iso(5 * HOUR), max_expires_at: iso(23 * HOUR), scheduled_end_at: null, ...over,
    }],
    session_participants: ['host', 'm1', 'm2'].map(member),
    session_locations: [],
    users: [],
  },
  ...extra,
});
async function withApi(options, fn) {
  const api = await startSessionsApi(options);
  try { await fn(api); } finally { await api.close(); }
}

test('S28: host can extend and schedule end; lease actually moves', async () => {
  const options = world();
  await withApi(options, async (api) => {
    const before = options.tables.sessions[0].lease_expires_at;
    const keep = await api.call('POST', `/${ID}/decision`, 'host', { action: 'keep_6h' });
    assert.equal(keep.status, 200);
    assert.ok(keep.body.leaseExpiresAt > before, 'lease extended');
    assert.equal(keep.body.scheduledEndAt, null);
    const end = await api.call('POST', `/${ID}/decision`, 'host', { action: 'end_1h' });
    assert.equal(end.status, 200);
    assert.ok(end.body.scheduledEndAt, 'scheduled end set');
  });
});

test('S28: group members get 403 NOT_HOST for extend/schedule, lease untouched', async () => {
  const options = world();
  await withApi(options, async (api) => {
    const before = { ...options.tables.sessions[0] };
    for (const user of ['m1', 'm2']) {
      for (const action of ['keep_6h', 'end_1h', 'end_2h']) {
        const res = await api.call('POST', `/${ID}/decision`, user, { action });
        assert.equal(res.status, 403, `${user} ${action}`);
        assert.equal(res.body.code, 'NOT_HOST', `${user} ${action}`);
      }
    }
    assert.equal(options.tables.sessions[0].lease_expires_at, before.lease_expires_at);
    assert.equal(options.tables.sessions[0].scheduled_end_at, before.scheduled_end_at);
  });
});

test('S28: pair drive — partner also refused, host allowed (documented choice)', async () => {
  const options = world({ max_participants: 2 });
  options.tables.session_participants = ['host', 'm1'].map(member);
  await withApi(options, async (api) => {
    const refused = await api.call('POST', `/${ID}/decision`, 'm1', { action: 'keep_6h' });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, 'NOT_HOST');
    const allowed = await api.call('POST', `/${ID}/decision`, 'host', { action: 'end_2h' });
    assert.equal(allowed.status, 200);
  });
});

test('S28: outsider still 403 not-participant, no lease data leaked', async () => {
  await withApi(world(), async (api) => {
    const res = await api.call('POST', `/${ID}/decision`, 'stranger', { action: 'keep_6h' });
    assert.equal(res.status, 403);
    assert.equal(res.body.leaseExpiresAt, undefined);
  });
});

test('S28: host transferred mid-request — old host refused, not told drive ended', async () => {
  const options = world();
  options.hooks = {
    before: (r) => {
      if (r.table === 'sessions' && r.op === 'update') {
        options.tables.sessions[0].creator_id = 'm1'; // transfer committed first
      }
    },
  };
  await withApi(options, async (api) => {
    const res = await api.call('POST', `/${ID}/decision`, 'host', { action: 'keep_6h' });
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'NOT_HOST');
    assert.equal(options.tables.sessions[0].status, 'active');
  });
});

test('S28: UI + broadcast guards present (modal disabled, receiver host-check)', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const modal = read('frontend/src/components/SessionContinuationModal.tsx');
  assert.match(modal, /isHost = false/);
  // Schedule-end stays host-only (2 buttons); keep_6h also opens
  // for an eligible stand-in (host silent >10min).
  assert.equal((modal.match(/disabled=\{!isHost\}/g) || []).length, 2);
  assert.match(modal, /disabled=\{!isHost && !canStandInExtend\}/);
  assert.match(modal, /Only the host/);
  assert.doesNotMatch(modal, /Either driver can extend/);
  const ctx = read('frontend/src/context/AppContext.tsx');
  assert.match(ctx, /action === 'end_1h' \|\| action === 'end_2h'/);
  assert.match(ctx, /canStandInExtend\(\{/);
  const idor = read('scripts/idor-test/run.js');
  assert.match(idor, /decision keep_6h denied NOT_HOST/);
  assert.match(idor, /decision end_1h denied NOT_HOST/);
});
