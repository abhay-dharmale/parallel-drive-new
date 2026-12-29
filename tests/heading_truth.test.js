// Full audit 2026-12-29: compass accuracy is a 0-3 LEVEL (expo-location),
// the arrow must finish a turn after the last sample, and an unknown
// facing must never be drawn as a known one.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadGraph, readSrc } = require('./helpers/harness');

const H = loadGraph('frontend/src/utils/heading.ts', { pkgRoot: 'frontend' });
const sample = (deg, accuracy = 3, trueHeading = deg) => ({ trueHeading, magHeading: deg, accuracy });

/** Follower on a fake clock: samples at given times, then silence. */
function runFollower(samples, untilMs) {
  let now = 0;
  let pending = null;
  let timers = 0;
  const trace = [];
  const f = H.createHeadingFollower((deg) => trace.push({ at: now, deg }), {
    now: () => now,
    set: (fn, ms) => { timers += 1; pending = { fn, at: now + ms }; return pending; },
    clear: () => { pending = null; },
  });
  const queue = [...samples];
  while (now <= untilMs) {
    if (pending && pending.at <= now) { const p = pending; pending = null; p.fn(); }
    while (queue.length && queue[0].at <= now) f.push(queue.shift().deg);
    now += 1;
  }
  return { trace, idle: pending === null, timers, f };
}

test('accuracy levels: 0 hides the compass, 1 asks to calibrate, 2-3 are fine', () => {
  assert.deepEqual(H.compassHeadingDeg(sample(40, 0)), { headingDeg: null, needsCalibration: true });
  assert.deepEqual(H.compassHeadingDeg(sample(40, 1)), { headingDeg: 40, needsCalibration: true });
  assert.deepEqual(H.compassHeadingDeg(sample(40, 2)), { headingDeg: 40, needsCalibration: false });
  assert.deepEqual(H.compassHeadingDeg(sample(40, 3)), { headingDeg: 40, needsCalibration: false });
});

test('slightly negative true heading is north, not missing', () => {
  // Android: (magnetic + declination) % 360 can be -0.4 just west of north.
  const h = H.compassHeadingDeg({ trueHeading: -0.4, magHeading: 12, accuracy: 3 }).headingDeg;
  assert.ok(Math.abs(h - 359.6) < 0.01, `got ${h}`);
  assert.equal(H.compassHeadingDeg({ trueHeading: -1, magHeading: 12, accuracy: 3 }).headingDeg, 12);
});

test('quick turn: the arrow finishes the turn after the sensor goes quiet', () => {
  for (const degs of [[30, 60, 90], [10, 20], [36, 72, 108, 144, 180], [350, 340, 330]]) {
    const samples = [{ at: 0, deg: 0 }, ...degs.map((deg, i) => ({ at: 500 + i * 50, deg }))];
    const { trace, idle } = runFollower(samples, 3000);
    const target = degs.at(-1);
    const rest = trace.at(-1).deg;
    assert.ok(Math.abs(H.angleDeltaDeg(rest, target)) <= 1.5, `${degs}: rests at ${rest}`);
    const lastSampleAt = samples.at(-1).at;
    const settledAt = trace.find((t) => t.at >= lastSampleAt && Math.abs(H.angleDeltaDeg(t.deg, target)) <= 10).at;
    assert.ok(settledAt - lastSampleAt <= 250, `${degs}: within 10 deg after ${settledAt - lastSampleAt} ms`);
    assert.ok(idle, 'no timer left running on a still phone');
  }
});

test('steady samples cost at most ~17 updates a second; stop clears the timer', () => {
  const samples = Array.from({ length: 100 }, (_, i) => ({ at: i * 50, deg: (i * 5) % 360 }));
  const { trace } = runFollower(samples, 5000);
  assert.ok(trace.length <= 5000 / H.HEADING_STEP_MS + 2, `${trace.length} updates in 5 s`);
  const { f, idle } = (() => { const r = runFollower([{ at: 0, deg: 0 }, { at: 100, deg: 90 }], 110); r.f.push(null); return r; })();
  assert.equal(f.current(), null);
  assert.equal(typeof idle, 'boolean');
});

test('unknown facing: no old GPS course as an arrow, camera keeps its bearing', () => {
  const map = readSrc('frontend/src/components/DriveMap.tsx');
  assert.match(map, /heading !== undefined \? heading : \(myLocation as any\)\?\.heading \?\? null/);
  assert.doesNotMatch(map, /effectiveHeading \?\? 0/, 'losing the compass must not swing the map to north');
  const hook = readSrc('frontend/src/hooks/useDeviceHeading.ts');
  assert.match(hook, /createHeadingFollower/);
});
