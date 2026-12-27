// Hardening pass, Phase 2: progress and arrival honesty (T-120, T-123),
// place search (S22/T-121), routing privacy (T-128).
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTsModule, readSrc } = require('./helpers/harness');

console.warn = () => {};
const M = 1 / 111_195; // degrees latitude per metre (equator longitude too)
const line = (...pts) => ({ type: 'LineString', coordinates: pts.map(([x, y]) => [x * M, y * M]) });
const at = (x, y, accuracy = 5) => ({ latitude: y * M, longitude: x * M, accuracy });

const routing = () => loadTsModule('frontend/src/services/routingService.ts', {
  '../utils/proximity': loadTsModule('frontend/src/utils/proximity.ts'),
}, { fetch: async () => { throw new Error('offline'); } });
const { getRouteProgress } = routing();

test('T-120: a loop starting next to its own end is not finished at the start', () => {
  const loop = line([0, 0], [1000, 0], [1000, 1000], [0, 1000], [0, 5]);
  const p = getRouteProgress(at(0, 4), loop, 3995, 400, undefined, 0);
  assert.ok(p.remainingDistanceMeters > 3900, `remaining ${p.remainingDistanceMeters}`);
  const end = getRouteProgress(at(0, 4), loop, 3995, 400, undefined, 3900);
  assert.ok(end.remainingDistanceMeters < 45, 'and is finished after driving it');
});

test('T-120: out-and-back on one road keeps the leg being driven', () => {
  const road = line([0, 0], [2000, 0], [0, 8]);
  let along = 0;
  let last = Infinity;
  for (let x = 0; x <= 1900; x += 25) {
    const p = getRouteProgress(at(x, 6), road, 4000, 400, undefined, along);
    assert.ok(p.remainingDistanceMeters <= last + 30, `jumped at ${x}`);
    assert.ok(p.remainingDistanceMeters > 2000, `on the outbound leg at ${x}`);
    along = p.alongMeters;
    last = p.remainingDistanceMeters;
  }
});

test('T-120: real progress is never held back by the previous position', () => {
  const road = line([0, 0], [5000, 0]);
  assert.equal(getRouteProgress(at(4000, 0), road, 5000, 500, undefined, 100).remainingDistanceMeters, 1000);
  assert.equal(getRouteProgress(at(100, 0), road, 5000, 500, undefined, 4000).remainingDistanceMeters, 4900);
});

test('T-120: degenerate geometry and steps never produce NaN', () => {
  for (const g of [line(), line([0, 0]), line([0, 0], [0, 0])]) {
    const p = getRouteProgress(at(0, 0), g, 0, 0, [], 0);
    for (const k of ['remainingDistanceMeters', 'remainingDurationSeconds', 'currentStepIndex', 'alongMeters']) {
      assert.ok(Number.isFinite(p[k]), k);
    }
  }
});

const nav = () => loadTsModule('frontend/src/utils/navProgress.ts');

test('T-123: arrival needs the driver to be where the route ends', () => {
  const { hasArrived } = nav();
  const base = { remainingMeters: 20, crossTrackMeters: 5, straightLineMeters: 20, accuracyMeters: 5 };
  assert.equal(hasArrived(base), true);
  assert.equal(hasArrived({ ...base, crossTrackMeters: 500, straightLineMeters: 520 }), false, 'far off the route');
  assert.equal(hasArrived({ ...base, remainingMeters: 3000, straightLineMeters: 40 }), false, 'across the river');
  assert.equal(hasArrived({ ...base, straightLineMeters: 400 }), true, 'road ends at a large campus');
  assert.equal(hasArrived({ ...base, remainingMeters: 150, crossTrackMeters: 60, straightLineMeters: 30 }), true, 'parked beside it');
  assert.equal(hasArrived({ ...base, remainingMeters: 45 }), true);
  assert.equal(hasArrived({ ...base, remainingMeters: 46, straightLineMeters: 46 }), false);
  assert.equal(hasArrived({ ...base, accuracyMeters: 200 }), false, 'coarse fix');
  assert.equal(hasArrived({ ...base, accuracyMeters: null }), true, 'accuracy unknown');
});

test('T-123: off-route counting at the 50 m / 40 m accuracy edges', () => {
  const { nextOffRouteSamples } = nav();
  assert.equal(nextOffRouteSamples(1, 49, 10), 0);
  assert.equal(nextOffRouteSamples(1, 50, 10), 0);
  assert.equal(nextOffRouteSamples(1, 51, 10), 2);
  assert.equal(nextOffRouteSamples(1, 51, 40), 2);
  assert.equal(nextOffRouteSamples(1, 51, 41), 0);
  assert.equal(nextOffRouteSamples(1, 51, null), 2);
});

test('T-120/T-123 wiring: the drive screen uses both', () => {
  const screen = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
  assert.ok(screen.includes('hasArrived({'));
  assert.ok(screen.includes('nextOffRouteSamples('));
  assert.ok(screen.includes('navAlongRef.current = progress.alongMeters'));
});

// ── Place search ──────────────────────────────────────────────
const photon = (name, lat, lng) => ({ features: [{ geometry: { coordinates: [lng, lat] }, properties: { name } }] });
const reply = (body, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body });
function geo(fetch, extra = {}) {
  const warned = [];
  const mod = loadTsModule('frontend/src/services/geocodingService.ts', {}, {
    fetch, console: { ...console, warn: (...a) => warned.push(a.map(String).join(' ')) }, ...extra,
  });
  return { ...mod, warned };
}

test('T-121 S22: results near one city are never served for another', async () => {
  const g = geo(async (url) => {
    const lat = Number(/[?&]lat=([-\d.]+)/.exec(url)?.[1] ?? 0);
    return reply(photon('Station', lat, 1));
  });
  assert.equal((await g.searchPlaces('Station', { latitude: 18.52, longitude: 73.85 }))[0].lat, 18.52);
  assert.equal((await g.searchPlaces('station', { latitude: 28.61, longitude: 77.2 }))[0].lat, 28.61);
  assert.equal((await g.searchPlaces('station'))[0].lat, 0, 'unbiased search is its own answer');
});

test('T-121: repeating a search nearby is answered from memory', async () => {
  let calls = 0;
  const g = geo(async () => { calls += 1; return reply(photon('Cafe', 18.5, 73.8)); });
  await g.searchPlaces('cafe', { latitude: 18.5201, longitude: 73.8501 });
  await g.searchPlaces('Cafe ', { latitude: 18.5203, longitude: 73.8502 });
  assert.equal(calls, 1);
});

test('T-121 S22: fallback requests are at least 1 s apart, even when started together', async () => {
  const at_ = [];
  let now = 1_000_000;
  const timers = {
    setTimeout: (fn, ms) => (ms > 5000 ? 0 : setImmediate(() => { now += ms; fn(); })),
    clearTimeout: () => {},
    Date: { now: () => now },
  };
  const g = geo(async (url) => {
    if (url.includes('photon')) return reply({}, false);
    at_.push(now);
    return reply([]);
  }, timers);
  await Promise.all([g.nominatimFetch('https://n/1'), g.nominatimFetch('https://n/2'), g.nominatimFetch('https://n/3')]);
  assert.equal(at_.length, 3);
  assert.ok(at_[1] - at_[0] >= 1000 && at_[2] - at_[1] >= 1000, JSON.stringify(at_));
});

test('T-121 S22: a failed search never writes the query or place to the log', async () => {
  const g = geo(async (url) => { throw new Error(`failed ${url}`); });
  assert.deepEqual(await g.searchPlaces('my secret home', { latitude: 18.5204, longitude: 73.8567 }), []);
  const log = g.warned.join('\n');
  assert.doesNotMatch(log, /secret|18\.52|73\.8|https?:/);
});

test('T-121: unusable coordinates are dropped and bias leaves the phone at ~1 km', async () => {
  const urls = [];
  const g = geo(async (url) => {
    urls.push(url);
    if (url.includes('photon')) return reply({}, false);
    return reply([{ display_name: 'Bad', lat: 'x', lon: '2' }, { display_name: 'Good, Town', lat: '1', lon: '2' }]);
  });
  const res = await g.searchPlaces('good', { latitude: 18.52043, longitude: 73.85674 });
  assert.deepEqual(res.map((r) => r.lat), [1]);
  assert.ok(urls.every((u) => !u.includes('18.5204') && !u.includes('73.8567')));
});

test('T-128: every partner point sent to a routing server is rounded to 3 decimals', async () => {
  const sent = [];
  const mod = loadTsModule('frontend/src/services/routingService.ts', {
    '../utils/proximity': loadTsModule('frontend/src/utils/proximity.ts'),
  }, { fetch: async (url, init) => { sent.push(decodeURIComponent(String(url)) + (init?.body ?? '')); throw new Error('offline'); } });
  const mine = { latitude: 18.5204321, longitude: 73.8567891 };
  const theirs = { latitude: 18.6123456, longitude: 73.9123456 };
  await mod.fetchDrivingRoute(mine, theirs, { purpose: 'partner', partnerPoint: 'destination' });
  await mod.fetchDrivingRoute(theirs, mine, { purpose: 'partner', partnerPoint: 'origin' });
  await mod.fetchDrivingRoute(mine, { latitude: 18.7, longitude: 73.7 }, { purpose: 'partner', via: theirs, partnerPoint: 'via' });
  assert.ok(sent.length >= 6, `both providers seen (${sent.length})`);
  for (const s of sent) {
    assert.doesNotMatch(s, /18\.6123|73\.9123/);
    assert.match(s, /18\.612/);
  }
});
