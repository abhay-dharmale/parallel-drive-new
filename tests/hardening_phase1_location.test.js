// Hardening pass, Phase 1: background sharing privacy (S1, S8,
// T-041/046/047/048/051/079). Drives the real locationService.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTsModule, tick, waitFor, deferred } = require('./helpers/harness');

function load({ session, roster = [], rosterError = null, store = new Map() } = {}) {
  const os = { bgStarted: false, stops: 0, task: null, watch: null };
  const db = { upserts: [], upsertResult: () => ({ error: null }), sessionGate: null, rosterReads: 0 };
  const row = {
    status: 'active', creator_id: 'host', partner_id: 'm1',
    created_at: new Date().toISOString(),
    lease_expires_at: null, max_expires_at: null, scheduled_end_at: null, ...session,
  };
  const from = (table) => ({
    upsert: async (v) => { db.upserts.push(v); return db.upsertResult(v); },
    select: () => {
      const f = {};
      const q = {
        eq: (k, v) => { f[k] = v; return q; },
        maybeSingle: async () => {
          if (table === 'session_participants') {
            db.rosterReads += 1;
            if (rosterError) return { data: null, error: rosterError };
            return { data: roster.includes(f.user_id) ? { user_id: f.user_id } : null, error: null };
          }
          if (db.sessionGate) await db.sessionGate(f.id);
          return { data: db.sessionRow ? db.sessionRow(f.id) : row, error: null };
        },
      };
      return q;
    },
  });
  const Location = {
    Accuracy: { High: 4, BestForNavigation: 6 }, ActivityType: { AutomotiveNavigation: 2 },
    getBackgroundPermissionsAsync: async () => ({ status: 'granted' }),
    requestBackgroundPermissionsAsync: async () => ({ status: 'granted' }),
    hasStartedLocationUpdatesAsync: async () => os.bgStarted,
    startLocationUpdatesAsync: async () => { os.bgStarted = true; },
    stopLocationUpdatesAsync: async () => { os.bgStarted = false; os.stops += 1; },
    watchPositionAsync: async (_o, cb) => { os.watch = cb; return { remove() {} }; },
    getCurrentPositionAsync: () => new Promise(() => {}),
  };
  const AsyncStorage = {
    multiSet: async (p) => p.forEach(([k, v]) => store.set(k, v)),
    multiRemove: async (ks) => ks.forEach((k) => store.delete(k)),
    getItem: async (k) => store.get(k) ?? null,
    setItem: async (k, v) => void store.set(k, v),
    removeItem: async (k) => void store.delete(k),
  };
  const svc = loadTsModule('frontend/src/services/locationService.ts', {
    'expo-location': Location,
    'expo-task-manager': { defineTask: (_n, h) => { os.task = h; } },
    '@react-native-async-storage/async-storage': { __esModule: true, default: AsyncStorage },
    '@supabase/supabase-js': {},
    './supabaseClient': { supabase: { from } },
    './locationCadence': loadTsModule('frontend/src/services/locationCadence.ts'),
  });
  return { svc, os, db, store };
}
const fix = (over = {}, coords = {}) => ({
  data: { locations: [{ timestamp: Date.now(), mocked: false,
    coords: { latitude: 18.5, longitude: 73.8, speed: 10, heading: 0, accuracy: 5, ...coords }, ...over }] },
});
const headless = (user, session = 's1') =>
  new Map([['pd.bg.sessionId', session], ['pd.bg.userId', user]]);

for (const member of ['m2', 'm3', 'm4']) {
  test(`T-041 S1: roster member ${member} keeps sharing from the background`, async () => {
    const h = load({ roster: ['host', 'm1', 'm2', 'm3', 'm4'], store: headless(member) });
    h.os.bgStarted = true;
    await h.os.task(fix());
    assert.equal(h.db.upserts.length, 1, 'durable row written');
    assert.equal(h.db.upserts[0].user_id, member);
    assert.equal(h.os.bgStarted, true, 'task keeps running');
  });
}

test('T-041: legacy pair pays no extra roster read', async () => {
  const h = load({ store: headless('m1') });
  await h.os.task(fix());
  assert.equal(h.db.upserts.length, 1);
  assert.equal(h.db.rosterReads, 0);
});

test('T-046/048: non-member stops; roster read error only skips the fix', async () => {
  const out = load({ roster: ['host', 'm1'], store: headless('stranger') });
  out.os.bgStarted = true;
  await out.os.task(fix());
  assert.equal(out.db.upserts.length, 0);
  assert.equal(out.os.bgStarted, false, 'confirmed non-member self-heals');

  const err = load({ rosterError: { message: 'timeout' }, store: headless('m3') });
  err.os.bgStarted = true;
  await err.os.task(fix());
  assert.equal(err.db.upserts.length, 0, 'fail closed');
  assert.equal(err.os.bgStarted, true, 'transient error must not kill sharing');
});

test('T-048: ended / expired / stale waiting never writes', async () => {
  const past = new Date(Date.now() - 1000).toISOString();
  for (const session of [
    { status: 'ended' }, { lease_expires_at: past }, { max_expires_at: past }, { scheduled_end_at: past },
    { status: 'waiting', created_at: new Date(Date.now() - 2 * 3600e3 - 1000).toISOString() },
  ]) {
    const h = load({ session, store: headless('host') });
    h.os.bgStarted = true;
    await h.os.task(fix());
    assert.equal(h.db.upserts.length, 0, JSON.stringify(session));
    assert.equal(h.os.bgStarted, false);
  }
});

test('T-079 S8: a verify in flight when the drive stops writes and sends nothing', async () => {
  const h = load();
  const sent = [];
  h.svc.startLocationTracking('s1', 'host', { send: async (m) => { sent.push(m); return 'ok'; } }, () => {}, false, true);
  await waitFor(() => h.os.bgStarted, 'bg start');
  const gate = deferred();
  let asked = false;
  h.db.sessionGate = () => { asked = true; return gate.promise; };
  const running = h.os.task(fix());
  await waitFor(() => asked, 'verify started');
  await h.svc.stopLocationTracking();
  gate.resolve();
  await running;
  assert.equal(h.db.upserts.length, 0, 'no durable write after stop');
  assert.equal(sent.length, 0, 'no broadcast after stop');
});

test('T-079 S8: headless verify in flight when identity is cleared writes nothing', async () => {
  const store = headless('host');
  const h = load({ store });
  h.db.sessionGate = async () => { store.delete('pd.bg.sessionId'); store.delete('pd.bg.userId'); };
  await h.os.task(fix());
  assert.equal(h.db.upserts.length, 0);
});

test('T-079 S8: failed-write retry is cancelled by the stop', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = load();
  h.db.upsertResult = () => ({ error: { message: 'offline' } });
  h.svc.startLocationTracking('s1', 'host', { send: async () => 'ok' }, () => {}, false, true);
  await h.svc.persistSessionLocation('s1', 'host', 1, 1);
  assert.equal(h.db.upserts.length, 1);
  await h.svc.stopLocationTracking();
  t.mock.timers.tick(10_000);
  assert.equal(h.db.upserts.length, 1, 'no post-end retry');
});

test('T-079: retry still fires while the drive is live, never over a newer write', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = load();
  h.svc.startLocationTracking('s1', 'host', { send: async () => 'ok' }, () => {}, false, true);
  h.db.upsertResult = () => ({ error: { message: 'blip' } });
  await h.svc.persistSessionLocation('s1', 'host', 1, 1);
  h.db.upsertResult = () => ({ error: null });
  t.mock.timers.tick(3_000);
  assert.equal(h.db.upserts.length, 2, 'one retry');

  h.db.upsertResult = () => ({ error: { message: 'blip' } });
  await h.svc.persistSessionLocation('s1', 'host', 2, 2);
  h.db.upsertResult = () => ({ error: null });
  await h.svc.persistSessionLocation('s1', 'host', 3, 3);
  t.mock.timers.tick(3_000);
  assert.deepEqual(h.db.upserts.map((u) => u.latitude), [1, 1, 2, 3], 'older retry cannot rewind the row');
  await h.svc.stopLocationTracking();
});

test('T-047: a dead verdict for drive A never stops drive B', async () => {
  const h = load();
  const gate = deferred();
  let asked = false;
  h.db.sessionRow = (id) => ({
    status: id === 'A' ? 'ended' : 'active', creator_id: 'host', partner_id: 'm1',
    created_at: new Date().toISOString(),
  });
  h.db.sessionGate = (id) => { if (id === 'A') { asked = true; return gate.promise; } };
  const ch = { send: async () => 'ok' };
  h.svc.startLocationTracking('A', 'host', ch, () => {}, false, true);
  await waitFor(() => h.os.bgStarted, 'A bg');
  const late = h.os.task(fix());
  await waitFor(() => asked, 'A verify');
  await h.svc.stopLocationTracking();
  const own = [];
  h.svc.startLocationTracking('B', 'host', ch, (c) => own.push(c), false, true);
  await waitFor(() => h.os.bgStarted && h.store.get('pd.bg.sessionId') === 'B', 'B bg');
  gate.resolve();
  await late;
  await tick(20);
  assert.equal(h.os.bgStarted, true, 'B background task alive');
  assert.equal(h.store.get('pd.bg.sessionId'), 'B');
  await h.os.watch({ timestamp: Date.now(), coords: { latitude: 2, longitude: 2, speed: 1, heading: 1, accuracy: 3 } });
  assert.equal(own.length, 1, 'B foreground watcher alive');
  await h.svc.stopLocationTracking();
});

test('T-051: a deferred fix keeps its own time; absurd or future clocks fall back to now', async () => {
  const taken = Date.now() - 90_000;
  for (const [timestamp, expected] of [
    [taken, taken], [Date.now() + 600_000, null], [0, null], [NaN, null],
  ]) {
    const h = load({ store: headless('host') });
    await h.os.task(fix({ timestamp }));
    const at = Date.parse(h.db.upserts[0].updated_at);
    if (expected) assert.equal(at, expected);
    else assert.ok(Math.abs(at - Date.now()) < 2_000, `${timestamp} -> now`);
  }
});

test('T-051: invalid coordinates are never shared', async () => {
  for (const coords of [{ latitude: NaN }, { longitude: 999 }, { latitude: undefined }]) {
    const h = load({ store: headless('host') });
    await h.os.task(fix({}, coords));
    assert.equal(h.db.upserts.length, 0, JSON.stringify(coords));
  }
});
