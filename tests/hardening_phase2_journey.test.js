// Hardening pass, Phase 2: meet / their-route journeys
// (T-098, T-100, T-108, T-109, T-110, T-111, T-119).
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadGraph, loadTsModule, readSrc, deferred, tick } = require('./helpers/harness');
const { createHookRunner } = require('./helpers/hooks');

const P = loadGraph('frontend/src/utils/partnerRoute.ts', { pkgRoot: 'frontend' });
const ME = { latitude: 18.5, longitude: 73.8 };
const THEM = { latitude: 18.6, longitude: 73.9 };
const A = { name: 'Airport', lat: 18.58, lng: 73.91 };
const B = { name: 'Beach', lat: 15.5, lng: 73.7 };

function journey(mode, over = {}) {
  const calls = [];
  const runner = createHookRunner();
  const { usePartnerRoute } = loadTsModule('frontend/src/hooks/usePartnerRoute.ts', {
    react: runner.react,
    '../utils/partnerRoute': P,
    '../services/routingService': {
      cancelPendingRouteRequest: () => {},
      fetchDrivingRoute: (from, to, opts) => {
        const d = deferred();
        calls.push({ from, to, opts, ...d });
        return d.promise;
      },
    },
  });
  const args = {
    mode, active: true, enabled: true, myLocation: ME, partnerLocation: THEM,
    partnerLastFixAt: Date.now(), partnerId: 'b', destination: A, now: Date.now(), ...over,
  };
  let out = runner.render(usePartnerRoute, args);
  return {
    calls,
    get out() { return out; },
    update(patch) { out = runner.update(patch); return out; },
    async answer(k, route) { calls[k].resolve(route); await tick(); await tick(); out = runner.flush(); return out; },
    unmount: () => runner.unmount(),
  };
}

for (const mode of ['meet', 'theirs']) {
  test(`T-100: destination change mid-${mode} retargets at once and never shows old numbers`, async () => {
    const j = journey(mode);
    try {
      await j.answer(0, { id: 'old' });
      assert.equal(j.out.tagCurrent, true);
      j.update({ destination: B });
      assert.equal(j.out.tagCurrent, false, 'old numbers are not labelled with the new place');
      assert.equal(j.calls.length, 2, 'refetch without waiting for the throttle');
      await j.answer(1, { id: 'new' });
      assert.equal(j.out.route.id, 'new');
      assert.equal(j.out.tagCurrent, true);
    } finally { j.unmount(); }
  });
}

test('T-100: a slow answer for the old destination is dropped', async () => {
  const j = journey('meet');
  try {
    j.update({ destination: B });
    assert.equal(j.calls.length, 2);
    await j.answer(1, { id: 'new' });
    await j.answer(0, { id: 'old' });
    assert.equal(j.out.route.id, 'new');
  } finally { j.unmount(); }
});

test('T-100: clearing mid-meet routes to the driver instead', async () => {
  const j = journey('meet');
  try {
    await j.answer(0, { id: 'via' });
    j.update({ destination: null });
    assert.equal(j.out.tagCurrent, false);
    assert.deepEqual([j.calls[1].to.latitude, j.calls[1].opts.partnerPoint], [THEM.latitude, 'destination']);
  } finally { j.unmount(); }
});

test('T-109: a failed refetch never leaves a route for another destination', async () => {
  const j = journey('meet');
  try {
    await j.answer(0, { id: 'old' });
    j.update({ destination: B });
    await j.answer(1, null);
    assert.equal(j.out.route, null);
    assert.deepEqual([1, 2, 3, 4, 9].map(P.retryDelayMs), [5000, 10000, 20000, 30000, 30000]);
  } finally { j.unmount(); }
});

test('T-110: switching driver clears the previous driver\'s route', async () => {
  const j = journey('meet');
  try {
    await j.answer(0, { id: 'to-b' });
    j.update({ partnerId: 'c', partnerLocation: { latitude: 18.9, longitude: 73.1 } });
    assert.equal(j.out.route, null);
  } finally { j.unmount(); }
});

const target = (over = {}) => P.journeyTargetState({
  targetId: 'b', targetSeen: true, currentId: 'b', rosterIds: ['b', 'c'], freshness: 'live', msInMode: 60_000, ...over,
});

test('T-110: a journey never moves to another driver when its driver leaves', () => {
  assert.equal(target(), 'ok');
  assert.equal(target({ currentId: 'c', rosterIds: ['c'] }), 'left');
  assert.equal(target({ currentId: 'c', rosterIds: ['c'], msInMode: 1000 }), 'left', 'no grace once seen');
  assert.equal(target({ currentId: 'c' }), 'reselect', 'still here: aim back at them');
});

test('T-110: after a restart the saved driver gets 30 s to appear', () => {
  const restored = { targetSeen: false, currentId: 'c', rosterIds: ['c'] };
  assert.equal(target({ ...restored, msInMode: 29_000 }), 'waiting');
  assert.equal(target({ ...restored, msInMode: 30_001 }), 'left');
  const nobody = { currentId: null, rosterIds: [], freshness: 'none' };
  assert.equal(target({ ...nobody, msInMode: 29_000 }), 'waiting');
  assert.equal(target({ ...nobody, msInMode: 30_001 }), 'offline');
});

test('T-110: offline ends the journey, paused does not', () => {
  assert.equal(target({ freshness: 'offline' }), 'offline');
  assert.equal(target({ freshness: 'paused' }), 'ok');
  assert.equal(target({ freshness: 'none' }), 'ok', 'first fix still on its way');
});

test('T-108: refetch thresholds are exact and the last move is caught up', () => {
  const at = (m) => ({ latitude: THEM.latitude + m / 111_195, longitude: THEM.longitude });
  const last = P.makeFetchedFor({ mode: 'meet', origin: ME, partner: THEM, destination: A, fetchedAt: 0 });
  const ask = (o) => P.decidePartnerRouteFetch({ mode: 'meet', last, me: ME, partner: THEM, destination: A, now: 60_000, ...o }).action;
  assert.equal(ask({ partner: at(148) }), 'skip');
  assert.equal(ask({ partner: at(152) }), 'fetch');
  const mine = (m) => ({ latitude: ME.latitude + m / 111_195, longitude: ME.longitude });
  assert.equal(ask({ me: mine(98) }), 'skip');
  assert.equal(ask({ me: mine(102) }), 'fetch');
  assert.equal(ask({ me: mine(500), myAccuracyMeters: 1500 }), 'skip');
  assert.deepEqual(P.decidePartnerRouteFetch({ mode: 'meet', last, me: ME, partner: at(300), destination: A, now: 5_000 }), { action: 'wait', retryInMs: 10_000 });
});

test('T-111: "met" needs 10 s together and releases beyond 150 m', () => {
  const latch = P.createArrivalLatch();
  assert.equal(latch.push(49, 0), false);
  assert.equal(latch.push(51, 5_000), false);
  assert.equal(latch.push(49, 6_000), false);
  assert.equal(latch.push(null, 10_000), false);
  assert.equal(latch.push(50, 11_000), false);
  assert.equal(latch.push(50, 21_000), true);
  assert.equal(latch.push(150, 22_000), true);
  assert.equal(latch.push(null, 23_000), true);
  assert.equal(latch.push(151, 24_000), false);
});

// Wiring only; behaviour on a phone is in the device script.
test('T-098/T-110/T-119 wiring on the drive screen', () => {
  const s = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
  assert.ok(s.includes("visible={!!appState.navInvite && !isNavigating && partnerMapMode !== 'theirs'}"), 'invite waits for the view to close');
  assert.ok(s.includes('journeyTargetState({'));
  const stop = s.slice(s.indexOf('const stopNavigation'), s.indexOf('const stopNavigation') + 400);
  assert.ok(stop.includes('if (!navStartGuardRef.current) return;'), 'second tap sends nothing');
});
