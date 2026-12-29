// Hardening pass, Phase 1: session routes (S3, S24-S27, T-012, T-015,
// T-021, T-024, T-027, T-028, T-036). Real router over loopback with
// an in-memory database.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startSessionsApi } = require('./helpers/harness');

console.error = () => {};
console.warn = () => {};
console.log = () => {};

const ID = '11111111-1111-4111-8111-111111111111';
const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();
const HOUR = 3600e3;
const row = (over = {}) => ({
  id: ID, code: 'ABC234', status: 'active', creator_id: 'host', partner_id: 'm1',
  max_participants: 5, joins_locked: false, created_at: iso(-HOUR), activated_at: iso(-HOUR),
  lease_expires_at: iso(5 * HOUR), max_expires_at: iso(23 * HOUR), scheduled_end_at: null, ...over,
});
const member = (user_id, i) => ({
  session_id: ID, user_id, role: i ? 'member' : 'host', color_index: i,
  joined_at: iso(-HOUR + i), last_seen_at: iso(),
});
const world = (over = {}, extra = {}) => ({
  tables: {
    sessions: [row(over)],
    session_participants: ['host', 'm1', 'm2'].map(member),
    session_locations: [{ session_id: ID, user_id: 'host' }],
    users: [],
  },
  ...extra,
});
async function withApi(options, fn) {
  const api = await startSessionsApi(options);
  try {
    await fn(api);
  } finally {
    await api.close();
  }
}
const isExpiryWrite = (r) => r.table === 'sessions' && r.op === 'update' && r.values.status === 'ended';

for (const [name, method, path, body] of [
  ['GET', 'GET', `/${ID}`],
  ['heartbeat', 'POST', `/${ID}/heartbeat`, {}],
]) {
  test(`T-021 S25: ${name} expiry loses to a concurrent extension`, async () => {
    const options = world({ lease_expires_at: iso(-1000) });
    options.hooks = {
      before: (r) => {
        if (isExpiryWrite(r)) options.tables.sessions[0].lease_expires_at = iso(6 * HOUR);
      },
    };
    await withApi(options, async (api) => {
      const res = await api.call(method, path, 'm1', body);
      assert.equal(options.tables.sessions[0].status, 'active', 'extended drive is not ended');
      assert.equal(res.body.status, 'active');
      assert.equal(options.tables.session_locations.length, 1, 'live positions kept');
    });
  });

  test(`T-021 S25: ${name} expires a due drive once and keeps the first reason`, async () => {
    const options = world({ lease_expires_at: iso(-1000) });
    options.hooks = {
      before: (r) => {
        if (isExpiryWrite(r)) {
          Object.assign(options.tables.sessions[0], { status: 'ended', termination_reason: 'user_ended' });
        }
      },
    };
    await withApi(options, async (api) => {
      const res = await api.call(method, path, 'm1', body);
      assert.equal(res.body.status, 'ended');
      assert.equal(options.tables.sessions[0].termination_reason, 'user_ended');
      assert.equal(res.body.terminationReason, 'user_ended');
    });
  });
}

test('T-021: boundaries — due at the instant, alive just before', async () => {
  for (const [over, ended, reason] of [
    [{ lease_expires_at: iso(0) }, true, 'lease_expired'],
    [{ lease_expires_at: iso(5000) }, false],
    [{ max_expires_at: iso(0) }, true, 'max_duration_reached'],
    [{ scheduled_end_at: iso(0) }, true, 'scheduled_end'],
    [{ activated_at: iso(-24 * HOUR), max_expires_at: null }, true, 'max_duration_reached'],
    [{ activated_at: iso(-6 * HOUR), lease_expires_at: null, max_expires_at: null }, true, 'lease_expired'],
  ]) {
    const options = world(over);
    await withApi(options, async (api) => {
      const res = await api.call('POST', `/${ID}/heartbeat`, 'host', {});
      assert.equal(res.body.status, ended ? 'ended' : 'active', JSON.stringify(over));
      if (ended) {
        assert.equal(res.body.terminationReason, reason);
        assert.equal(options.tables.session_locations.length, 0, 'positions deleted');
      }
    });
  }
});

test('T-021: a waiting drive joined while its timeout is being written stays alive', async () => {
  const options = world({ status: 'waiting', partner_id: null, created_at: iso(-3 * HOUR), activated_at: null });
  options.hooks = {
    before: (r) => {
      if (isExpiryWrite(r)) {
        Object.assign(options.tables.sessions[0], { status: 'active', activated_at: iso(), partner_id: 'm1' });
      }
    },
  };
  await withApi(options, async (api) => {
    const res = await api.call('GET', `/${ID}`, 'host');
    assert.equal(options.tables.sessions[0].status, 'active');
    assert.equal(res.status, 200);
  });
});

test('T-021: a decision cannot revive an expired drive', async () => {
  const options = world({ lease_expires_at: iso(-1000) });
  await withApi(options, async (api) => {
    const res = await api.call('POST', `/${ID}/decision`, 'host', { action: 'keep_6h' }); // S28: host-only
    assert.equal(res.status, 410);
    assert.equal(options.tables.sessions[0].status, 'ended');
  });
});

test('T-024 S3: a heartbeat racing the leave cannot put the leaver back', async () => {
  const options = world();
  options.hooks = {
    before: (r) => {
      if (r.table === 'session_participants' && r.op === 'update') {
        // leave_session committed between the session read and here.
        options.tables.session_participants = options.tables.session_participants.filter((p) => p.user_id !== 'm1');
        options.tables.sessions[0].partner_id = 'm2';
      }
    },
  };
  options.rpc = {
    heal_session_roster: ({ p_session_id }, tables) => {
      const s = tables.sessions.find((x) => x.id === p_session_id);
      for (const [u, i] of [[s.creator_id, 0], [s.partner_id, 1]]) {
        if (u && !tables.session_participants.some((p) => p.user_id === u)) {
          tables.session_participants.push(member(u, i));
        }
      }
      return { data: null, error: null };
    },
  };
  await withApi(options, async (api) => {
    await api.call('POST', `/${ID}/heartbeat`, 'm1', {});
    assert.deepEqual(options.tables.session_participants.map((p) => p.user_id).sort(), ['host', 'm2']);
  });
});

test('T-027: a database failure is 503, never "not a member" or "not found"', async () => {
  for (const table of ['session_participants', 'sessions']) {
    const options = world();
    options.hooks = {
      before: (r) => (r.table === table && r.op === 'select' ? { error: { code: '57014', message: 'timeout' } } : null),
    };
    await withApi(options, async (api) => {
      for (const [method, path, body] of [
        ['GET', `/${ID}`], ['POST', `/${ID}/heartbeat`, {}], ['GET', `/${ID}/time`],
        ['GET', `/${ID}/pro-grant`], ['POST', `/${ID}/decision`, { action: 'keep_6h' }],
      ]) {
        const res = await api.call(method, path, 'm2', body);
        assert.equal(res.status, 503, `${table} down: ${method} ${path}`);
      }
    });
  }
});

test('T-022: strangers get 403 and a missing drive 404 (no data either way)', async () => {
  await withApi(world(), async (api) => {
    const res = await api.call('GET', `/${ID}`, 'stranger');
    assert.equal(res.status, 403);
    assert.deepEqual(Object.keys(res.body), ['error']);
    assert.equal((await api.call('GET', '/22222222-2222-4222-8222-222222222222', 'host')).status, 404);
  });
});

test('T-028 S27: an already-ended leave/end answers without the old roster', async () => {
  const roster = [{ userId: 'host', displayName: 'A', role: 'host', colorIndex: 0 }];
  const ended = async () => ({
    data: { success: true, ended: true, alreadyEnded: true, sessionId: ID, status: 'ended', hostId: 'host', participants: roster },
    error: null,
  });
  await withApi(world({ status: 'ended' }, { rpc: { leave_session: ended, end_session_for_all: ended } }), async (api) => {
    for (const [method, path] of [['POST', 'leave'], ['PATCH', 'end']]) {
      const res = await api.call(method, `/${ID}/${path}`, 'm1', {});
      assert.equal(res.status, 200);
      assert.equal(res.body.alreadyEnded, true);
      assert.deepEqual(res.body.participants, [], path);
    }
  });
});

test('T-036 S24: outsiders cannot burn the budget members need to leave, end or lock', async () => {
  const refuse = (id) => id === 'host' || id === 'm1';
  const rpc = Object.fromEntries(
    [['leave_session', 'p_user_id'], ['end_session_for_all', 'p_actor_id'], ['set_joins_locked', 'p_actor_id']].map(
      ([name, key]) => [name, async (a) => ({
        data: refuse(a[key])
          ? { success: true, sessionId: ID, status: 'active', hostId: 'host', participants: [] }
          : { success: false, code: 'NOT_PARTICIPANT' },
        error: null,
      })]
    )
  );
  await withApi(world({}, { rpc }), async (api) => {
    const seen = [];
    for (let i = 0; i < 260; i += 20) {
      seen.push(...(await Promise.all(
        Array.from({ length: 20 }, (_, k) => [
          api.call('POST', `/${ID}/leave`, `sybil-${(i + k) % 10}`, {}),
          api.call('POST', `/${ID}/decision`, `sybil-${10 + ((i + k) % 10)}`, { action: 'keep_6h' }),
        ]).flat()
      )));
    }
    assert.ok(seen.every((r) => r.status === 403 || r.status === 429));
    assert.equal((await api.call('POST', `/${ID}/join-lock`, 'host', { locked: true })).status, 200);
    assert.equal((await api.call('POST', `/${ID}/leave`, 'm1', {})).status, 200);
    assert.equal((await api.call('POST', `/${ID}/decision`, 'host', { action: 'end_1h' })).status, 200); // S28: host-only
    assert.equal((await api.call('PATCH', `/${ID}/end`, 'host', {})).status, 200);
  });
});

test('T-036: members still share one bounded budget for group actions', async () => {
  const options = world();
  options.tables.session_participants = ['host', 'm1', 'm2', 'm3', 'm4'].map(member);
  await withApi(options, async (api) => {
    // S28: member extend/schedule attempts are refused 403
    // NOT_HOST and, like other refusals, do not drain the
    // group's shared budget — the host can still act after.
    const refused = await Promise.all(
      ['m1', 'm2', 'm3', 'm4'].flatMap((u) =>
        Array.from({ length: 30 }, () => api.call('POST', `/${ID}/decision`, u, { action: 'end_2h' }))
      )
    );
    assert.ok(refused.every((r) => r.status === 403 && r.body.code === 'NOT_HOST'));
    assert.equal((await api.call('POST', `/${ID}/decision`, 'host', { action: 'end_2h' })).status, 200);
  });
});

test('T-012 S26: a code still held by an ended drive is retried, not a 500', async () => {
  const options = world({ status: 'ended' });
  let inserts = 0;
  options.hooks = {
    before: (r) => {
      if (r.table === 'sessions' && r.op === 'insert' && ++inserts <= 2) {
        return { error: { code: '23505', message: 'duplicate key value violates unique constraint "sessions_code_key"' } };
      }
      return null;
    },
  };
  let rotations = 0;
  options.rpc = {
    rotate_session_code: async (a) =>
      ++rotations <= 2
        ? { data: null, error: { code: '23505', message: 'duplicate key' } }
        : { data: { success: true, sessionId: ID, code: a.p_new_code, participants: [] }, error: null },
  };
  await withApi(options, async (api) => {
    const created = await api.call('POST', '/create', 'newhost', { displayName: 'New' });
    assert.equal(created.status, 201);
    assert.equal(inserts, 3);
    const codes = api.supabase.calls;
    const tried = codes.filter((c) => c.table === 'sessions' && c.op === 'insert').map((c) => c.values.code);
    assert.equal(new Set(tried).size, 3, 'a fresh code each time');
    assert.equal((await api.call('POST', `/${ID}/code/rotate`, 'host', {})).status, 200);
  });
});

test('T-015: a failed host row leaves no joinable orphan', async () => {
  const options = world();
  options.hooks = {
    before: (r) => (r.table === 'session_participants' && r.op === 'insert' ? { error: { code: '57014', message: 'x' } } : null),
  };
  await withApi(options, async (api) => {
    const res = await api.call('POST', '/create', 'newhost', { displayName: 'New' });
    assert.equal(res.status, 500);
    assert.equal(options.tables.sessions.filter((s) => s.creator_id === 'newhost').length, 0);
  });
});
