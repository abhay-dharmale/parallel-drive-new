const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');
const ts = require(path.join(repoRoot, 'frontend/node_modules/typescript'));

function loadModule(rel, stubs = {}) {
  const src = readSrc(rel);
  const out = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const m = { exports: {} };
  const localRequire = (id) => {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    throw new Error(`unstubbed import ${id} in ${rel}`);
  };
  new Function('module', 'exports', 'require', out)(m, m.exports, localRequire);
  return m.exports;
}

const dr = loadModule('frontend/src/utils/deadReckoning.ts');
const cad = loadModule('frontend/src/services/locationCadence.ts');
const sync = loadModule('frontend/src/services/music/syncTiming.ts');

const distM = (a, b) => {
  const R = 6371000;
  const dLat = ((b.latitude - a.latitude) * Math.PI) / 180;
  const dLng = ((b.longitude - a.longitude) * Math.PI) / 180;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((a.latitude * Math.PI) / 180) *
      Math.cos((b.latitude * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

test('PR #42 low-network top-4', async (t) => {
  await t.test('1. Dead reckoning glides, caps at 10s, decays, honest without motion', () => {
    const fix = {
      latitude: 18.6298,
      longitude: 73.7997,
      speedMps: 10, // 36 km/h
      headingDeg: 90, // east
      fixAtMs: 1_000_000,
    };
    const at5 = dr.deadReckonedPosition(fix, fix.fixAtMs + 5000);
    assert.equal(at5.extrapolated, true);
    const d5 = distM(fix, at5);
    assert.ok(d5 > 35 && d5 < 50, `5s at 10m/s decaying ≈ 42m, got ${d5}`);
    assert.ok(at5.longitude > fix.longitude, 'moved east');
    assert.ok(Math.abs(at5.latitude - fix.latitude) < 0.0002, 'no north drift');

    // Cap: 30s gap projects no further than 10s gap.
    const at10 = dr.deadReckonedPosition(fix, fix.fixAtMs + 10000);
    const at30 = dr.deadReckonedPosition(fix, fix.fixAtMs + 30000);
    assert.ok(Math.abs(distM(at10, at30)) < 0.01, 'capped at 10s');
    // Decayed: less than naive 100m.
    assert.ok(distM(fix, at10) < 85, 'speed decay bounds overshoot');

    // No motion data / parked → sits on the fix.
    for (const f of [
      { ...fix, speedMps: null },
      { ...fix, headingDeg: null },
      { ...fix, speedMps: 0.5 },
    ]) {
      const p = dr.deadReckonedPosition(f, fix.fixAtMs + 5000);
      assert.equal(p.extrapolated, false);
      assert.equal(p.latitude, fix.latitude);
    }
    // Ease: converges, snaps last metre.
    let pos = { latitude: fix.latitude, longitude: fix.longitude };
    for (let i = 0; i < 40; i++) pos = dr.easeTowardFix(pos, at5, 250);
    assert.ok(distM(pos, at5) < 1, 'eases onto fresh fix');
  });

  await t.test('2. Adaptive cadence: tight when close/meet, sparse far/parked/off', () => {
    const base = {
      speedMps: 12,
      partnerGapM: 5000,
      navigating: false,
      meeting: false,
      screenOn: true,
      quality: 'live',
    };
    assert.equal(cad.locationCadence({ ...base, meeting: true }).minIntervalMs, 1000);
    assert.equal(
      cad.locationCadence({ ...base, navigating: true, partnerGapM: 300 }).minIntervalMs,
      1000
    );
    assert.equal(cad.locationCadence({ ...base, partnerGapM: 300 }).minIntervalMs, 2000);
    assert.equal(cad.locationCadence({ ...base, partnerGapM: 1500 }).minIntervalMs, 4000);
    assert.equal(cad.locationCadence(base).minIntervalMs, 8000);
    assert.equal(cad.locationCadence({ ...base, speedMps: 0 }).minIntervalMs, 15000);
    // Screen off / weak link stretch, ceiling respected, meet immune.
    const mid = { ...base, partnerGapM: 1500 };
    assert.equal(cad.locationCadence({ ...mid, screenOn: false }).minIntervalMs, 8000);
    assert.equal(cad.locationCadence({ ...mid, quality: 'weak' }).minIntervalMs, 6000);
    // Far is already sparse: its 200 m gate no longer covers for a
    // longer timer, so it stays at 8 s (delta audit 2026-12-31).
    assert.equal(cad.locationCadence({ ...base, screenOn: false }).minIntervalMs, 8000);
    assert.equal(cad.locationCadence({ ...base, quality: 'weak' }).minIntervalMs, 8000);
    assert.equal(
      cad.locationCadence({ ...base, meeting: true, screenOn: false, quality: 'offline' })
        .minIntervalMs,
      1000,
      'meet responsiveness never degraded'
    );
    // Gate: interval OR displacement opens; first fix always sends.
    const c = cad.locationCadence(base);
    assert.equal(
      cad.shouldBroadcastFix({ cadence: c, nowMs: 100, lastBroadcastAtMs: 0, displacementM: null }),
      true
    );
    assert.equal(
      cad.shouldBroadcastFix({ cadence: c, nowMs: 5000, lastBroadcastAtMs: 1000, displacementM: 5 }),
      false
    );
    assert.equal(
      cad.shouldBroadcastFix({ cadence: c, nowMs: 5000, lastBroadcastAtMs: 1000, displacementM: 40 }),
      false,
      'far apart: 40 m no longer opens the gate (200 m now)'
    );
    assert.equal(
      cad.shouldBroadcastFix({ cadence: c, nowMs: 5000, lastBroadcastAtMs: 1000, displacementM: 200 }),
      true,
      'displacement opens the gate early'
    );
    assert.equal(
      cad.shouldBroadcastFix({ cadence: c, nowMs: 9500, lastBroadcastAtMs: 1000, displacementM: 0 }),
      true
    );
    // Message maths: far-apart cruise 8s vs old 4s halves counted msgs.
    assert.equal(cad.countedMessagesPerDriveHour(4000), 3600);
    assert.equal(cad.countedMessagesPerDriveHour(8000), 1800);
    assert.equal(cad.countedMessagesPerDriveHour(1000), 14400);
  });

  await t.test('3. Clock estimator: window 8, min-delay pick, jitter spread', () => {
    const est = new sync.ClockOffsetEstimator();
    assert.equal(est.best(), null);
    assert.equal(est.jitterMs(), 0);
    est.add({ rttMs: 400, offsetMs: 50, atMs: 1 });
    est.add({ rttMs: 80, offsetMs: 120, atMs: 2 });
    est.add({ rttMs: 300, offsetMs: 70, atMs: 3 });
    assert.equal(est.offsetMs(), 120, 'min-RTT sample wins');
    assert.equal(est.rttMs(), 80);
    assert.equal(est.jitterMs(), 220, 'second-worst minus best');
    for (let i = 0; i < 10; i++) est.add({ rttMs: 90 + i, offsetMs: 100, atMs: 10 + i });
    assert.equal(est.size, 8, 'window capped at 8');
    est.add({ rttMs: NaN, offsetMs: 0, atMs: 99 });
    assert.equal(est.size, 8, 'invalid samples rejected');

    // Jitter-aware margin: weak variable link waits longer, bounded.
    const calm = sync.startMarginMs('native', 'native', 80, 0);
    const jittery = sync.startMarginMs('native', 'native', 80, 500);
    assert.equal(jittery - calm, 500);
    assert.ok(sync.startMarginMs('youtube', 'youtube', 2000, 5000) <= 950 + 250 + 700);
    assert.equal(sync.startMarginMs('native', 'native', 80), calm, 'jitter optional');
  });

  await t.test('4. Drift policy: nudge native, dead-band+seek YouTube/Spotify', () => {
    // Native small drift → proportional nudge, sign correct.
    const behind = sync.driftCorrection({ source: 'audius', signedDriftMs: 400 });
    assert.equal(behind.kind, 'nudge');
    assert.ok(behind.rate > 1 && behind.rate <= 1.02);
    const ahead = sync.driftCorrection({ source: 'audius', signedDriftMs: -400 });
    assert.equal(ahead.kind, 'nudge');
    assert.ok(ahead.rate < 1 && ahead.rate >= 0.98);
    assert.equal(sync.driftCorrection({ source: 'audius', signedDriftMs: 100 }).kind, 'none');
    assert.equal(sync.driftCorrection({ source: 'audius', signedDriftMs: 1500 }).kind, 'seek');
    // YouTube/Spotify device-verified bands on a calm link.
    assert.equal(sync.driftCorrection({ source: 'youtube', signedDriftMs: 350 }).kind, 'none');
    assert.equal(sync.driftCorrection({ source: 'youtube', signedDriftMs: 500 }).kind, 'seek');
    assert.equal(sync.driftCorrection({ source: 'spotify', signedDriftMs: 500 }).kind, 'none');
    assert.equal(sync.driftCorrection({ source: 'spotify', signedDriftMs: 700 }).kind, 'seek');
    // Jitter widens the band toward the 1.5s research ceiling.
    assert.equal(
      sync.driftCorrection({ source: 'youtube', signedDriftMs: 900, jitterMs: 800 }).kind,
      'none',
      'jittery link: do not chase with seeks'
    );
    assert.equal(
      sync.driftCorrection({ source: 'youtube', signedDriftMs: 1600, jitterMs: 5000 }).kind,
      'seek',
      'ceiling still seeks'
    );
  });

  await t.test('5. Wiring contracts: payload, gate, display-only, rate reset', () => {
    const loc = readSrc('frontend/src/services/locationService.ts');
    assert.ok(loc.includes('cadenceAllowsBroadcast'), 'broadcast gated by cadence');
    assert.ok(loc.includes('speed: bgSpeed'), 'background payload carries speed');
    assert.ok(loc.includes('setLocationCadenceContext'), 'context setter exported');
    const ctx = readSrc('frontend/src/context/AppContext.tsx');
    assert.ok(ctx.includes('ClockOffsetEstimator'), 'estimator wired');
    assert.ok(ctx.includes('clockJitterMsRef.current'), 'jitter feeds margin + drift');
    assert.ok(ctx.includes('driftCorrection({'), 'drift policy in tick handler');
    assert.ok(ctx.includes('audioService.setRate(1)'), 'nudge rate reset');
    assert.ok(ctx.includes('gapM: proximity.distanceMeters'), 'gap feeds cadence');
    assert.ok(ctx.includes('nearestGapMeters('), 'nearest driver decides');
    const map = readSrc('frontend/src/components/DriveMap.tsx');
    assert.ok(map.includes('deadReckonedPosition'), 'puck dead-reckoned in DriveMap');
    assert.ok(map.includes('partnerMarkerPos'), 'marker uses display position');
    const audius = readSrc('frontend/src/services/music/AudiusProvider.ts');
    assert.ok(audius.includes('setPlaybackRate'), 'native rate control');
  });
});
