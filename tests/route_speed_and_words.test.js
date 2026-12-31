// Routes: right words, right arrows, no needless waiting (2026-12-31).
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadGraph, loadTsModule, tick } = require('./helpers/harness');

const nav = loadTsModule('frontend/src/utils/navGuidance.ts');

const routing = (fetchImpl) => {
  global.fetch = fetchImpl;
  return loadGraph('frontend/src/services/routingService.ts', { pkgRoot: 'frontend' });
};
const json = (body) => ({ ok: true, status: 200, json: async () => body });
const never = () => new Promise(() => {});
const FROM = { latitude: 18.52, longitude: 73.85 };
const TO = { latitude: 18.53, longitude: 73.86 };
const encode6 = (points) => {
  let out = '';
  let pLat = 0;
  let pLng = 0;
  const put = (v) => {
    let n = v < 0 ? ~(v << 1) : v << 1;
    while (n >= 0x20) { out += String.fromCharCode((0x20 | (n & 0x1f)) + 63); n >>= 5; }
    out += String.fromCharCode(n + 63);
  };
  for (const [lat, lng] of points) {
    const a = Math.round(lat * 1e6);
    const b = Math.round(lng * 1e6);
    put(a - pLat); put(b - pLng); pLat = a; pLng = b;
  }
  return out;
};
const valhalla = (maneuvers) => ({
  trip: {
    summary: { length: 1.5, time: 200 },
    legs: [{
      shape: encode6([[18.52, 73.85], [18.525, 73.855], [18.53, 73.86]]),
      summary: { length: 1.5, time: 200 }, maneuvers,
    }],
  },
});

test('OSRM U-turns and roundabout exits are spoken as such', () => {
  const { buildManeuverInstruction } = routing(never);
  assert.match(buildManeuverInstruction('turn', 'uturn', 'MG Road').instruction, /U-turn/);
  assert.match(buildManeuverInstruction('continue', 'uturn').instruction, /U-turn/);
  assert.equal(
    buildManeuverInstruction('roundabout', 'right', 'MG Road', 3).instruction,
    'At the roundabout, take the 3rd exit onto MG Road'
  );
  assert.equal(buildManeuverInstruction('fork', 'straight').instruction, 'Continue straight');
});

test('a street called Brighton Road is not a right turn', async () => {
  const r = routing(async (url) => (String(url).includes('valhalla')
    ? json(valhalla([
        { type: 1, instruction: 'Drive north.', length: 0.5, time: 60, begin_shape_index: 0 },
        { type: 8, instruction: 'Continue on Brighton Road.', length: 0.5, time: 60, begin_shape_index: 1 },
        { type: 15, instruction: 'Turn left onto Wright Street.', length: 0.5, time: 60, begin_shape_index: 1 },
        { type: 4, instruction: 'You have arrived at your destination.', length: 0, time: 0, begin_shape_index: 2 },
      ]))
    : json({ code: 'NoRoute' })));
  const { steps } = await r.fetchDrivingRoute(FROM, TO);
  assert.deepEqual(
    steps.map((s) => nav.maneuverIconName(s.maneuver.type, s.maneuver.modifier)),
    ['navigate', 'go-straight', 'turn-left', 'finish-flag']
  );
});

test('a route is shown as soon as the main server answers', async () => {
  const r = routing(async (url) => (String(url).includes('valhalla')
    ? json(valhalla([{ type: 1, instruction: 'Drive north.', length: 1.5, time: 200, begin_shape_index: 0 }]))
    : never()));
  const route = await Promise.race([r.fetchDrivingRoute(FROM, TO), tick(1500).then(() => 'still waiting')]);
  assert.notEqual(route, 'still waiting');
  assert.equal(route.distanceMeters, 1500);
});

test('a silent main server does not keep the driver waiting for the backup', async () => {
  const r = routing(async (url) => (String(url).includes('valhalla') ? never() : json({
    code: 'Ok',
    routes: [{ distance: 1600, duration: 200, geometry: { type: 'LineString', coordinates: [[73.85, 18.52], [73.86, 18.53]] }, legs: [{ steps: [] }] }],
  })));
  const from = Date.now();
  const route = await r.fetchDrivingRoute(FROM, TO, { purpose: 'destination', quick: true });
  assert.equal(route.distanceMeters, 1600);
  assert.ok(Date.now() - from < 4500, `${Date.now() - from} ms`);
});
