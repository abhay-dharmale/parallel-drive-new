const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');
const ts = require(path.join(repoRoot, 'frontend/node_modules/typescript'));

function loadModule(rel) {
  const src = readSrc(rel);
  const out = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const m = { exports: {} };
  new Function('module', 'exports', 'require', out)(m, m.exports, () => {
    throw new Error(`unstubbed import in ${rel}`);
  });
  return m.exports;
}

const NR = loadModule('frontend/src/services/networkResilience.ts');
const RS = loadModule('frontend/src/utils/routeSplit.ts');

// ── Timeout budgets ──────────────────────────────────────────────
test('budgets: no network path may stall the UI for 30s', () => {
  for (const [name, ms] of Object.entries(NR.TIMEOUT_BUDGETS_MS)) {
    assert.ok(ms <= 12_000, `${name} budget ${ms}ms exceeds 12s`);
    assert.ok(ms >= 1_000, `${name} budget ${ms}ms implausibly small`);
  }
  const supa = readSrc('frontend/src/services/supabaseClient.ts');
  assert.ok(!supa.includes('?? 30_000'), 'authFetch 30s default retired');
});

// ── Backoff / heartbeat cadence ──────────────────────────────────
test('backoff: exponential, jittered, capped', () => {
  const rand = () => 1; // max jitter factor = 1
  assert.equal(NR.backoffMs(0, 500, 30_000, rand), 500);
  assert.equal(NR.backoffMs(1, 500, 30_000, rand), 1000);
  assert.equal(NR.backoffMs(10, 500, 30_000, rand), 30_000);
  const lo = NR.backoffMs(2, 500, 30_000, () => 0);
  assert.equal(lo, 1000, 'jitter floor is half the ceiling');
});

test('heartbeat: 20s healthy, backs off to ≤60s on failure streak', () => {
  assert.equal(NR.heartbeatDelayMs(0), 20_000);
  const d1 = NR.heartbeatDelayMs(1, () => 1);
  const d5 = NR.heartbeatDelayMs(5, () => 1);
  assert.ok(d1 > 20_000 && d1 <= 60_000);
  assert.ok(d5 >= d1 && d5 <= 60_000);
});

test('tick interval: 1s live, relaxed on weak/offline', () => {
  assert.equal(NR.tickIntervalMs('live'), 1000);
  assert.ok(NR.tickIntervalMs('weak') > 1000);
  assert.ok(NR.tickIntervalMs('offline') > 1000);
});

// ── Circuit breaker ──────────────────────────────────────────────
test('circuit breaker: opens after 3 failures, half-opens after window', () => {
  let now = 0;
  const cb = new NR.CircuitBreaker(3, 15_000, () => now);
  assert.equal(cb.isOpen(), false);
  cb.recordFailure();
  cb.recordFailure();
  assert.equal(cb.isOpen(), false, 'two failures still closed');
  cb.recordFailure();
  assert.equal(cb.isOpen(), true, 'third failure opens');
  now = 14_999;
  assert.equal(cb.isOpen(), true);
  now = 15_000;
  assert.equal(cb.isOpen(), false, 'half-open probe allowed');
  cb.recordFailure();
  assert.equal(cb.isOpen(), true, 'failed probe re-opens');
  now = 30_000;
  assert.equal(cb.isOpen(), false);
  cb.recordSuccess();
  assert.equal(cb.failureCount, 0);
  assert.equal(cb.isOpen(), false);
});

// ── Offline queue ────────────────────────────────────────────────
test('offline queue: dedupe latest-wins, expiry, cap', () => {
  const q = new NR.OfflineQueue(3, 60_000);
  q.enqueue('vibe:☕', { n: 1 }, 0);
  q.enqueue('vibe:☕', { n: 2 }, 1000);
  assert.equal(q.size, 1, 'same key dedupes');
  q.enqueue('a', {}, 0);
  q.enqueue('b', {}, 0);
  q.enqueue('c', {}, 0);
  assert.equal(q.size, 3, 'capped, oldest dropped');
  const drained = q.drain(30_000);
  assert.equal(drained.length, 3);
  assert.equal(q.size, 0);
  q.enqueue('old', {}, 0);
  assert.equal(q.drain(61_000).length, 0, 'expired entries drop silently');
});

// ── Handshake watchdog ───────────────────────────────────────────
test('handshake watchdog: resend before local start, weak waits longer', () => {
  for (const quality of ['live', 'weak', 'offline']) {
    const w = NR.handshakeWatchdogMs(quality);
    assert.ok(w.resendReadyAtMs < w.localStartAtMs, `${quality}: resend precedes local start`);
    assert.ok(w.localStartAtMs <= 12_000, `${quality}: receiver never waits >12s prepared-silent`);
  }
  assert.ok(
    NR.handshakeWatchdogMs('weak').localStartAtMs >
      NR.handshakeWatchdogMs('live').localStartAtMs
  );
  const ctx = readSrc('frontend/src/context/AppContext.tsx');
  assert.ok(ctx.includes('armReceiverWatchdog'), 'watchdog armed on ready');
  assert.ok(ctx.includes('clearReceiverWatchdog(eventId)'), 'watchdog cleared by start_at');
});

// ── Dispatch coalescing (scroll-freeze root cause) ───────────────
test('position coalescing: sub-500ms updates are noops, seeks pass', () => {
  assert.equal(NR.positionUpdateIsNoop(10_100, 200_000, 10_400, 200_000), true);
  assert.equal(NR.positionUpdateIsNoop(10_100, 200_000, 10_600, 200_000), false);
  assert.equal(NR.positionUpdateIsNoop(10_100, 0, 10_200, 200_000), false, 'duration arrival passes');
  assert.equal(NR.positionUpdateIsNoop(10_100, 200_000, 60_000, 200_000), false, 'seek passes');
});

test('location coalescing: jitter skipped, travel/heading/freshness pass', () => {
  const prev = { latitude: 18.52, longitude: 73.85, heading: 90, updatedAtMs: 1000 };
  assert.equal(
    NR.locationUpdateIsNoop(prev, { latitude: 18.52001, longitude: 73.85001, heading: 92 }, 1500),
    true,
    '<3m jitter within 2s skipped'
  );
  assert.equal(
    NR.locationUpdateIsNoop(prev, { latitude: 18.521, longitude: 73.85, heading: 90 }, 1500),
    false,
    'real travel passes'
  );
  assert.equal(
    NR.locationUpdateIsNoop(prev, { latitude: 18.52, longitude: 73.85, heading: 140 }, 1500),
    false,
    'heading swing passes (camera bearing)'
  );
  assert.equal(
    NR.locationUpdateIsNoop(prev, { latitude: 18.52, longitude: 73.85, heading: 90 }, 3500),
    false,
    'fix ≥2s later always lands (freshness truth)'
  );
  assert.equal(NR.locationUpdateIsNoop(null, { latitude: 0, longitude: 0 }, 0), false);
});

// ── Route split geometry ─────────────────────────────────────────
test('route split: via waypoint splits legs at shared seam', () => {
  const coords = [
    [73.8, 18.5],
    [73.85, 18.52],
    [73.9, 18.55],
    [73.95, 18.6],
  ];
  const legs = RS.splitRouteAtWaypoint(coords, { latitude: 18.52, longitude: 73.85 });
  assert.ok(legs.toWaypoint.length >= 2);
  assert.ok(legs.afterWaypoint.length >= 2);
  const seamA = legs.toWaypoint[legs.toWaypoint.length - 1];
  const seamB = legs.afterWaypoint[0];
  assert.deepEqual(seamA, seamB, 'legs share the seam vertex — no gap');
  assert.deepEqual(legs.afterWaypoint[legs.afterWaypoint.length - 1], [73.95, 18.6]);
});

test('route split: waypoint at destination → no second leg', () => {
  const coords = [
    [73.8, 18.5],
    [73.9, 18.55],
  ];
  const legs = RS.splitRouteAtWaypoint(coords, { latitude: 18.55, longitude: 73.9 });
  assert.ok(legs.toWaypoint.length >= 2);
  assert.equal(legs.afterWaypoint, null);
});

test('route split: projection lands mid-segment, degenerate input safe', () => {
  const coords = [
    [0, 0],
    [10, 0],
  ];
  const legs = RS.splitRouteAtWaypoint(coords, { latitude: 1, longitude: 4 });
  assert.deepEqual(legs.toWaypoint[legs.toWaypoint.length - 1], [4, 0]);
  assert.deepEqual(legs.afterWaypoint[0], [4, 0]);
  assert.deepEqual(RS.splitRouteAtWaypoint(null, { latitude: 0, longitude: 0 }), {
    toWaypoint: null,
    afterWaypoint: null,
  });
  assert.deepEqual(RS.splitRouteAtWaypoint([[0, 0]], { latitude: 0, longitude: 0 }), {
    toWaypoint: null,
    afterWaypoint: null,
  });
});

// ── Wiring contracts ─────────────────────────────────────────────
test('wiring: scroll fight, clipped subviews, prefetch gating, waiting card', () => {
  const music = readSrc('frontend/src/components/MusicTab.tsx');
  assert.ok(music.includes('removeClippedSubviews={false}'), 'clipped subviews off');
  assert.ok(
    !music.includes('offset: listViewportRef.current.offset'),
    'drag no longer snaps list back'
  );
  assert.ok(
    music.includes("if (connectionQuality !== 'live') return;"),
    'thumbnail prefetch gated on healthy link'
  );
  const screen = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
  assert.ok(
    !screen.includes('styles.waitingHeroBanner, styles.partnerSlotMinHeight'),
    'waiting card no longer pinned to 132dp'
  );
  const map = readSrc('frontend/src/components/DriveMap.tsx');
  assert.ok(map.includes('meet-route-after-source'), 'after-partner leg rendered');
  assert.ok(map.includes('splitRouteAtWaypoint'), 'split geometry wired');
  const ctx = readSrc('frontend/src/context/AppContext.tsx');
  assert.ok(ctx.includes('flushQueuedBroadcasts(channel)'), 'vibe queue flushes on resubscribe');
  assert.ok(ctx.includes('positionUpdateIsNoop('), 'position coalescing wired');
  assert.ok(ctx.includes('locationUpdateIsNoop('), 'location coalescing wired');
});
