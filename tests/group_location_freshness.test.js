// Full audit 2026-12-29: per-member stored-position fallback, and
// broadcast cadence that follows the NEAREST driver in a group.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadGraph, readSrc } = require('./helpers/harness');

const NR = loadGraph('frontend/src/services/networkResilience.ts', { pkgRoot: 'frontend' });
const P = loadGraph('frontend/src/utils/participants.ts', { pkgRoot: 'frontend' });
const C = loadGraph('frontend/src/services/locationCadence.ts', { pkgRoot: 'frontend' });
const ctx = readSrc('frontend/src/context/AppContext.tsx');

const ME = { latitude: 18.5204, longitude: 73.8567 };
const north = (m) => ({ latitude: ME.latitude + m / 111320, longitude: ME.longitude });
const member = (userId, m) => ({ userId, location: m == null ? null : north(m) });

test('one silent member is polled while the others keep broadcasting', () => {
  const now = 1_000_000;
  const rx = new Map([['a', now - 2_000], ['b', now - 3_000], ['c', now - 40_000]]);
  assert.deepEqual(NR.membersNeedingStoredFix(['a', 'b', 'c', 'd'], rx, now), ['c', 'd']);
});

test('healthy drive still costs zero polls; a clock jump back polls', () => {
  const now = 1_000_000;
  assert.deepEqual(NR.membersNeedingStoredFix(['a', 'b'], new Map([['a', now - 1], ['b', now - 24_999]]), now), []);
  assert.deepEqual(NR.membersNeedingStoredFix(['a'], new Map([['a', now + 60_000]]), now), ['a']);
});

test('wiring: receipt is stamped per sender, and only by a real position', () => {
  const handler = ctx.slice(
    ctx.indexOf("channel.on('broadcast', { event: 'location_update' }"),
    ctx.indexOf("{ event: 'destination_set' }")
  );
  const senderAt = handler.indexOf('if (!isFromPartner(senderUserId))');
  const gateAt = handler.indexOf('if (fixAt === null) return;');
  const stampAt = handler.indexOf('fixReceivedAtRef.current.set(senderUserId as string, Date.now())');
  assert.ok(senderAt > -1 && gateAt > senderAt && stampAt > gateAt);
  const ack = ctx.slice(ctx.indexOf("{ event: 'sync_probe_ack' }"), ctx.indexOf('Authoritative Session Reconciliation'));
  assert.doesNotMatch(ack, /fixReceivedAtRef/, 'a probe reply carries no position');
  assert.equal((ctx.match(/fixReceivedAtRef\.current\.clear\(\)/g) || []).length, 2, 'reset on drive end and foreground return');
});

test('nearest driver decides the cadence, whoever joined first', () => {
  // First-joined partner 5 km away, member c 100 m away.
  const others = [member('partner', 5000), member('c', 100), member('d', null)];
  const gap = P.nearestGapMeters(ME, others, { userId: 'partner', gapM: 5000 });
  assert.ok(Math.abs(gap - 100) < 2, `got ${gap}`);
  const cadence = (partnerGapM) =>
    C.locationCadence({ speedMps: 10, partnerGapM, navigating: false, meeting: false, screenOn: true, quality: 'live' }).minIntervalMs;
  assert.equal(cadence(gap), 2000);
  assert.equal(cadence(5000), 8000, 'what the group used to get');
});

test('a fresh fix replaces that member\'s old distance; pair and unknown stay as before', () => {
  assert.equal(P.nearestGapMeters(ME, [member('c', 100)], { userId: 'c', gapM: 900 }), 900);
  assert.equal(P.nearestGapMeters(ME, [member('partner', null)], { userId: 'partner', gapM: 700 }), 700);
  assert.equal(P.nearestGapMeters(null, [member('c', 100)], null), null);
  assert.equal(P.nearestGapMeters(ME, [], null), null);
});

test('wiring: every cadence push goes through the nearest-driver helper', () => {
  assert.equal((ctx.match(/setLocationCadenceContext\(\{\s*partnerGapM/g) || []).length, 1);
  assert.equal((ctx.match(/pushCadenceGap\(/g) || []).length, 3);
});
