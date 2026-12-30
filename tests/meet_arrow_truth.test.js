// Full audit 2026-12-29: the arrow on screen must point where the
// partner really is: icon drawn at 45 deg, map turned under the puck,
// old positions, and gaps smaller than the GPS error.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadGraph, readSrc } = require('./helpers/harness');

const H = loadGraph('frontend/src/utils/heading.ts', { pkgRoot: 'frontend' });
const P = loadGraph('frontend/src/utils/participants.ts', { pkgRoot: 'frontend' });
const map = readSrc('frontend/src/components/DriveMap.tsx');
const screen = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');

const ME = { latitude: 18.5204, longitude: 73.8567 };
const north = (m) => ({ latitude: ME.latitude + m / 111320, longitude: ME.longitude });
const base = { me: ME, myHeadingDeg: 0, myAccuracyMeters: 5 };

test('the navigate icon is drawn tilted; rotation corrects exactly that tilt', () => {
  const icon = /'navigate': \{[\s\S]*?d=\\"m([\d.]+) ([\d.]+)/.exec(readSrc('frontend/src/components/iconRegistry.ts'));
  const [tipX, tipY] = [Number(icon[1]), Number(icon[2])];
  const drawnAt = (Math.atan2(tipX - 12, 12 - tipY) * 180) / Math.PI;
  for (const wanted of [0, 45, 90, 180, 270]) {
    const shown = H.normalizeDeg(drawnAt + H.navigateIconRotationDeg(wanted));
    assert.ok(Math.abs(H.angleDeltaDeg(wanted, shown)) < 1, `want ${wanted}, shown ${shown}`);
  }
});

test('puck arrow allows for the turned map (markers never turn with it)', () => {
  assert.equal(H.screenRotationDeg(90, 90), 0, 'driving east on a map turned east: arrow points up');
  assert.equal(H.screenRotationDeg(10, 350), 20);
  assert.equal(H.screenRotationDeg(90, 0), 90);
  assert.match(map, /onRegionDidChange=\{handleRegionChange\}/);
  assert.match(map, /navigateIconRotationDeg\(puckRotation\)/);
  assert.doesNotMatch(map, /rotate: `\$\{effectiveHeading/);
  assert.match(screen, /navigateIconRotationDeg\(\s*meetFinalApproach\.relativeDeg/);
});

test('fix age 0/15/60/120 s: live, dimmed, no arrow, nothing', () => {
  const at = (ageMs) => H.finalApproach({ ...base, partnerExact: north(60), partnerFixAgeMs: ageMs });
  assert.deepEqual([at(0).freshness, at(0).direction], ['live', 'straight ahead']);
  assert.equal(at(15_000).freshness, 'live');
  assert.deepEqual([at(16_000).freshness, at(16_000).direction], ['stale', 'straight ahead']);
  const paused = at(61_000);
  assert.deepEqual([paused.active, paused.freshness, paused.relativeDeg, paused.direction], [true, 'paused', null, null]);
  assert.equal(at(121_000).active, false);
});

test('closer than the GPS error: no made-up direction', () => {
  const near = H.finalApproach({ ...base, partnerExact: north(10), myAccuracyMeters: 14 });
  assert.deepEqual([near.active, near.withinError, near.relativeDeg, near.direction], [true, true, null, null]);
  // The partner's phone can be the imprecise one (indoors, parking).
  const theirs = H.finalApproach({ ...base, partnerExact: north(40), partnerAccuracyMeters: 45 });
  assert.deepEqual([theirs.withinError, theirs.weakGps], [true, true]);
  assert.equal(H.finalApproach({ ...base, partnerExact: north(10) }).direction, 'straight ahead');
});

test('one definition of the final-approach distance', () => {
  const R = loadGraph('frontend/src/utils/partnerRoute.ts', { pkgRoot: 'frontend' });
  assert.equal(H.FINAL_APPROACH_METERS, R.FINAL_APPROACH_METERS);
  assert.doesNotMatch(readSrc('frontend/src/utils/heading.ts'), /FINAL_APPROACH_METERS = \d/);
});

test('partner accuracy reaches the arrow, for every member', () => {
  const [entry] = P.normalizeRosterEntries([{ userId: 'c', displayName: 'C' }]);
  const records = P.mergeRosterRecords([], [entry]);
  const next = P.applyParticipantFix(records, 'c', { ...north(5), fixAt: 1, accuracyM: 30 });
  assert.equal(next[0].accuracyM, 30);
  assert.equal(P.applyParticipantFix(next, 'c', { ...north(6), fixAt: 2 })[0].accuracyM, null);
  assert.match(screen, /partnerAccuracyMeters: selectedRecord\?\.accuracyM/);
});

test('wiring: arrow only for the journey\'s own driver; unknown facing draws no arrow', () => {
  assert.match(screen, /partnerExact: journeyOnTarget \? partnerMapLocation : null/);
  assert.match(screen, /meetFinalApproach\.relativeDeg != null \? \(/);
});

test('starting or stopping guidance reaches the group even if the selected driver is offline', () => {
  assert.equal((screen.match(/if \(channel && othersToTell && appState\.user\)/g) || []).length, 2);
  assert.match(screen, /othersToTell = partner\?\.isConnected \|\| rosterOthers\.length > 0/);
});
