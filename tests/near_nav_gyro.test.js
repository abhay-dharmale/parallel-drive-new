// Near-partner navigation + real gyro/compass heading + paywall
// date-stepper removal (2026-12-29).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadGraph } = require('./helpers/harness');

const H = loadGraph('frontend/src/utils/heading.ts', { pkgRoot: 'frontend' });
const P = loadGraph('frontend/src/utils/partnerRoute.ts', { pkgRoot: 'frontend' });
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

// ~1 degree latitude = 111320 m; helper places partner N metres north.
const ME = { latitude: 18.5204, longitude: 73.8567 };
const north = (m) => ({ latitude: ME.latitude + m / 111320, longitude: ME.longitude });
const east = (m) => ({
  latitude: ME.latitude,
  longitude: ME.longitude + m / (111320 * Math.cos((ME.latitude * Math.PI) / 180)),
});

test('compass: stationary rotate phone — arrow follows facing, wraps 359->1', () => {
  let h = null;
  for (const sample of [350, 355, 359, 1, 5, 10]) {
    h = H.smoothHeadingDeg(h, sample);
  }
  assert.ok(h > 0 && h < 20, `wrapped smoothly, got ${h}`);
  // deadband: sensor jitter does not move the arrow
  assert.equal(H.smoothHeadingDeg(90, 91), 90);
  // real 90-degree turn is followed fast
  let t = 0;
  for (let i = 0; i < 6; i++) t = H.smoothHeadingDeg(t, 90);
  assert.ok(Math.abs(H.angleDeltaDeg(t, 90)) < 5, `turn tracked, got ${t}`);
});

test('heading source: compass slow, GPS course driving, interference honest', () => {
  // accuracy = expo-location calibration level (0 none .. 3 high)
  const compass = { trueHeading: 40, magHeading: 38, accuracy: 3 };
  // stationary: compass wins even with a stale GPS course
  assert.deepEqual(
    H.resolveHeading({ compass, smoothedCompassDeg: 40, gpsCourseDeg: 200, speedMps: 0 }),
    { headingDeg: 40, source: 'compass', needsCalibration: false }
  );
  // walking 1.4 m/s: still compass (facing, not course)
  assert.equal(
    H.resolveHeading({ compass, smoothedCompassDeg: 40, gpsCourseDeg: 200, speedMps: 1.4 }).source,
    'compass'
  );
  // driving: GPS course wins (phone mount != car direction)
  assert.deepEqual(
    H.resolveHeading({ compass, smoothedCompassDeg: 40, gpsCourseDeg: 200, speedMps: 12 }),
    { headingDeg: 200, source: 'gps-course', needsCalibration: false }
  );
  // magnetic interference: no lying arrow standing still
  const bad = { trueHeading: 40, magHeading: 38, accuracy: 0 };
  const r = H.resolveHeading({ compass: bad, smoothedCompassDeg: null, gpsCourseDeg: null, speedMps: 0 });
  assert.equal(r.headingDeg, null);
  assert.equal(r.needsCalibration, true);
  // ...but driving through interference still gets course
  assert.equal(
    H.resolveHeading({ compass: bad, smoothedCompassDeg: null, gpsCourseDeg: 90, speedMps: 8 }).headingDeg,
    90
  );
  // indoor weak compass accuracy asks for figure-8 calibration
  assert.equal(H.compassHeadingDeg({ trueHeading: -1, magHeading: 123, accuracy: 1 }).needsCalibration, true);
  assert.equal(H.compassHeadingDeg({ trueHeading: -1, magHeading: 123, accuracy: 1 }).headingDeg, 123);
});

test('bearing + relative arrow: ahead/right/behind/left', () => {
  assert.ok(Math.abs(H.bearingToDeg(ME, north(100))) < 1);
  assert.ok(Math.abs(H.bearingToDeg(ME, east(100)) - 90) < 1);
  assert.equal(H.relativeBearingDeg(0, 90), 90);
  assert.equal(H.relativeBearingDeg(350, 10), 20);
  assert.equal(H.directionWord(0), 'straight ahead');
  assert.equal(H.directionWord(90), 'to your right');
  assert.equal(H.directionWord(-90), 'to your left');
  assert.equal(H.directionWord(180), 'behind you');
});

test('final approach at 10/25/50/100/300m active, beyond inactive, weak GPS flagged', () => {
  for (const d of [10, 25, 50, 100, 300]) {
    const fa = H.finalApproach({ me: ME, partnerExact: north(d), myHeadingDeg: 0, myAccuracyMeters: 5 });
    assert.equal(fa.active, true, `${d}m active`);
    assert.ok(Math.abs(fa.distanceMeters - d) < 2, `${d}m distance`);
    assert.ok(Math.abs(fa.relativeDeg) < 2, `${d}m straight ahead facing north`);
    assert.equal(fa.direction, 'straight ahead');
  }
  assert.equal(H.finalApproach({ me: ME, partnerExact: north(400), myHeadingDeg: 0 }).active, false);
  // facing south, partner north = behind you
  assert.equal(H.finalApproach({ me: ME, partnerExact: north(50), myHeadingDeg: 180 }).direction, 'behind you');
  // weak GPS: accuracy circle bigger than half the gap
  assert.equal(
    H.finalApproach({ me: ME, partnerExact: north(50), myHeadingDeg: 0, myAccuracyMeters: 80 }).weakGps,
    true
  );
  // no heading: distance still honest, arrow relative unknown
  const noH = H.finalApproach({ me: ME, partnerExact: north(50), myHeadingDeg: null });
  assert.equal(noH.relativeDeg, null);
  assert.ok(noH.distanceMeters > 45);
});

test('near bands tighten route refetch inside 300m, far unchanged', () => {
  assert.deepEqual(P.nearBand(50), { throttleMs: 3000, myMoveMeters: 10, partnerMoveMeters: 10 });
  assert.deepEqual(P.nearBand(250), { throttleMs: 5000, myMoveMeters: 25, partnerMoveMeters: 25 });
  assert.equal(P.nearBand(2000).throttleMs, P.PARTNER_ROUTE_THROTTLE_MS);
  // decision: partner 40m away, moved 15m, 4s since fetch -> fetch (old rules: skip/wait)
  const last = P.makeFetchedFor({
    mode: 'meet', origin: ME, partner: north(55), destination: null, fetchedAt: 1000,
  });
  const d = P.decidePartnerRouteFetch({
    mode: 'meet', last, me: ME, partner: north(40), destination: null, now: 5000,
  });
  assert.equal(d.action, 'fetch');
  // far away same movement still skips (no extra provider calls)
  const lastFar = P.makeFetchedFor({
    mode: 'meet', origin: ME, partner: north(2055), destination: null, fetchedAt: 1000,
  });
  assert.equal(
    P.decidePartnerRouteFetch({ mode: 'meet', last: lastFar, me: ME, partner: north(2040), destination: null, now: 5000 }).action,
    'skip'
  );
});

test('paywall: date stepper gone, plans direct', () => {
  const src = read('frontend/src/components/ProPaywallModal.tsx');
  assert.ok(!src.includes('Going on a trip?'));
  assert.ok(!src.includes('planTripPass'));
  assert.ok(!src.includes('stepper'));
  assert.ok(src.includes('packages.map'));
});

test('heading hook: expo-location compass, gated subscription, no new dep', () => {
  const hook = read('frontend/src/hooks/useDeviceHeading.ts');
  assert.match(hook, /watchHeadingAsync/);
  assert.match(hook, /args\.enabled/);
  assert.match(hook, /remove\(\)/);
  const pkg = JSON.parse(read('frontend/package.json'));
  assert.ok(!pkg.dependencies['expo-sensors'], 'no new package needed');
  const screen = read('frontend/src/screens/ActiveDriveScreen.tsx');
  assert.match(screen, /useDeviceHeading/);
  assert.match(screen, /heading=\{deviceHeading\.headingDeg\}/);
  assert.match(screen, /meetFinalApproach/);
});
