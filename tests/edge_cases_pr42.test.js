const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const ts = require(path.join(repoRoot, 'frontend/node_modules/typescript'));

function loadTsModule(relPath) {
  const fullPath = path.join(repoRoot, relPath);
  const src = fs.readFileSync(fullPath, 'utf8');
  const out = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', out)(mod, mod.exports, () => {
    throw new Error(`unstubbed import in ${relPath}`);
  });
  return mod.exports;
}

test('deadReckoning guards non-finite coordinates, timestamps, and dtMs', () => {
  const { deadReckonedPosition, easeTowardFix } = loadTsModule(
    'frontend/src/utils/deadReckoning.ts'
  );

  const nanLat = deadReckonedPosition(
    { latitude: NaN, longitude: 73.8, speedMps: 15, headingDeg: 90, fixAtMs: 1000 },
    3000
  );
  assert.equal(nanLat.extrapolated, false);
  assert.ok(Number.isNaN(nanLat.latitude));

  const nanFixAt = deadReckonedPosition(
    { latitude: 18.6, longitude: 73.8, speedMps: 15, headingDeg: 90, fixAtMs: NaN },
    3000
  );
  assert.equal(nanFixAt.extrapolated, false);
  assert.equal(nanFixAt.latitude, 18.6);
  assert.equal(nanFixAt.longitude, 73.8);

  const easedNaNDt = easeTowardFix(
    { latitude: 18.6, longitude: 73.8 },
    { latitude: 18.61, longitude: 73.81 },
    NaN
  );
  assert.equal(easedNaNDt.latitude, 18.6);
  assert.equal(easedNaNDt.longitude, 73.8);
});

test('DriveMap skips 4Hz dead reckoning below MIN_EXTRAPOLATE_SPEED_MPS', () => {
  const mapSrc = fs.readFileSync(
    path.join(repoRoot, 'frontend/src/components/DriveMap.tsx'),
    'utf8'
  );
  assert.match(mapSrc, /MIN_EXTRAPOLATE_SPEED_MPS/);
  assert.match(mapSrc, /fix\.speedMps\s*>=\s*MIN_EXTRAPOLATE_SPEED_MPS/);
});

test('locationService resets cadenceContext on full tracking stop', () => {
  const locSrc = fs.readFileSync(
    path.join(repoRoot, 'frontend/src/services/locationService.ts'),
    'utf8'
  );
  const stopIdx = locSrc.indexOf('export async function stopLocationTracking');
  assert.notEqual(stopIdx, -1);
  const stopTail = locSrc.slice(stopIdx);
  assert.match(
    stopTail,
    /cadenceContext\s*=\s*\{\s*partnerGapM:\s*null,\s*meeting:\s*false,\s*screenOn:\s*true,\s*quality:\s*'live'\s*\}/
  );
});

test('AudiusProvider and AppContext reset playback rate and clock estimator cleanly', () => {
  const audius = fs.readFileSync(
    path.join(repoRoot, 'frontend/src/services/music/AudiusProvider.ts'),
    'utf8'
  );
  assert.equal((audius.match(/setPlaybackRate\(1,\s*'high'\)/g) || []).length >= 2, true);

  const ctx = fs.readFileSync(
    path.join(repoRoot, 'frontend/src/context/AppContext.tsx'),
    'utf8'
  );
  const sessionCleanupStart = ctx.indexOf('if (!session && trackingSessionRef.current)');
  const sessionCleanupEnd = ctx.indexOf('void locationService.stopLocationTracking();', sessionCleanupStart);
  const sessionBlock = ctx.slice(sessionCleanupStart, sessionCleanupEnd);
  assert.match(sessionBlock, /clockEstimatorRef\.current\s*=\s*new ClockOffsetEstimator\(\)/);
  assert.match(sessionBlock, /clockJitterMsRef\.current\s*=\s*0/);
  assert.match(sessionBlock, /audioService\.setRate\(1\)/);
  assert.match(ctx, /state\.music\.tickAuthorityUserId === state\.user\?\.id[\s\S]{0,120}audioService\.setRate\(1\)/);
});
