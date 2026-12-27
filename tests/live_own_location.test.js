// Live own-location (device test 2026-12-27): own point did not
// move during navigation. Root causes pinned here:
//  1. The GPS watcher only started once a PARTNER was in state, so
//     waiting-solo navigation froze puck/camera/remaining/off-route
//     on the one-shot mount fix. Tracking now starts with the
//     session in local-only mode (zero network) and upgrades to
//     sharing when a partner lands.
//  2. Navigation watcher had distanceInterval 5 — slow movement
//     suppressed fixes between 5m hops. Now 0 (1s time gate only).
//  3. A superseded watchPositionAsync resolving late removed the
//     CURRENT subscription; a rejected one froze location forever.
//     Generation guard + bounded retry.
//  4. Background-task fixes never fed the own puck, so a dead
//     foreground watcher froze it while the partner saw us move.
//  5. Partner distance only recomputed on partner fixes.
//  6. Own puck/camera had no dead reckoning between 1Hz fixes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const ts = require(path.join(repoRoot, 'frontend/node_modules/typescript'));
const readSrc = (rel) =>
  fs.readFileSync(path.join(repoRoot, rel), 'utf8').replace(/\r\n/g, '\n');

function loadTsModule(relPath, stubs = {}) {
  const out = ts.transpileModule(readSrc(relPath), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', out)(mod, mod.exports, (name) => {
    if (name in stubs) return stubs[name];
    throw new Error(`unstubbed import ${name} in ${relPath}`);
  });
  return mod.exports;
}

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, label, ms = 3_000) {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${label}`);
    await tick(5);
  }
}

function loadLocationService() {
  const os = {
    watchCalls: [], // {options, callback, resolve, reject, removed}
    bgStarted: false,
    bgStarts: 0,
    taskHandler: null,
    oneShot: { latitude: 18.52, longitude: 73.85 },
  };
  const Location = {
    Accuracy: { High: 4, BestForNavigation: 6 },
    ActivityType: { AutomotiveNavigation: 2 },
    getBackgroundPermissionsAsync: async () => ({ status: 'granted' }),
    requestBackgroundPermissionsAsync: async () => ({ status: 'granted' }),
    hasStartedLocationUpdatesAsync: async () => os.bgStarted,
    startLocationUpdatesAsync: async () => {
      os.bgStarted = true;
      os.bgStarts += 1;
    },
    stopLocationUpdatesAsync: async () => {
      os.bgStarted = false;
    },
    watchPositionAsync: (options, callback) =>
      new Promise((resolve, reject) => {
        os.watchCalls.push({ options, callback, resolve, reject, removed: false });
      }),
    getCurrentPositionAsync: async () => ({
      coords: { ...os.oneShot, heading: 90, speed: 10, accuracy: 5 },
      mocked: false,
    }),
  };
  const store = new Map();
  const AsyncStorage = {
    multiSet: async (pairs) => pairs.forEach(([k, v]) => store.set(k, v)),
    multiRemove: async (keys) => keys.forEach((k) => store.delete(k)),
    getItem: async (k) => store.get(k) ?? null,
    setItem: async (k, v) => store.set(k, v),
    removeItem: async (k) => store.delete(k),
  };
  const db = { upserts: 0 };
  const supabase = {
    from: (table) => ({
      upsert: async () => {
        db.upserts += 1;
        return { error: null };
      },
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({
            data: {
              status: 'active',
              creator_id: 'u1',
              partner_id: 'u2',
              created_at: new Date().toISOString(),
              lease_expires_at: null,
              max_expires_at: null,
              scheduled_end_at: null,
            },
            error: null,
          }),
        }),
      }),
    }),
  };
  const svc = loadTsModule('frontend/src/services/locationService.ts', {
    'expo-location': Location,
    'expo-task-manager': {
      defineTask: (name, handler) => {
        os.taskHandler = handler;
      },
    },
    '@react-native-async-storage/async-storage': {
      __esModule: true,
      default: AsyncStorage,
    },
    '@supabase/supabase-js': {},
    './supabaseClient': { supabase },
    './locationCadence': loadTsModule('frontend/src/services/locationCadence.ts'),
  });
  const settleWatch = (i) => {
    const call = os.watchCalls[i];
    call.resolve({
      remove: () => {
        call.removed = true;
      },
    });
    return call;
  };
  const emitFix = (i, latitude, longitude) =>
    os.watchCalls[i].callback({
      coords: { latitude, longitude, heading: 90, speed: 10, accuracy: 5 },
      mocked: false,
    });
  return { svc, os, db, settleWatch, emitFix };
}

test('local-only tracking moves own location with zero network, then upgrades to sharing', async () => {
  const { svc, os, db, settleWatch, emitFix } = loadLocationService();
  const sent = [];
  const channel = { send: async (msg) => sent.push(msg) };
  const fixes = [];

  // Waiting solo: no partner, no channel yet.
  svc.startLocationTracking('s1', 'u1', null, (c) => fixes.push(c), false, false);
  assert.equal(os.watchCalls.length, 1, 'watcher starts without a partner');
  settleWatch(0);
  await tick(10); // one-shot immediate fix
  await emitFix(0, 18.521, 73.851);
  await emitFix(0, 18.522, 73.852);
  assert.ok(fixes.length >= 3, `own fixes flow locally (${fixes.length})`);
  assert.equal(fixes[fixes.length - 1].latitude, 18.522);
  assert.equal(sent.length, 0, 'no broadcast while solo');
  assert.equal(db.upserts, 0, 'no durable write while solo');
  assert.equal(os.bgStarts, 0, 'no background service while solo');

  // Partner joins: upgrade to sharing on the same session.
  svc.startLocationTracking('s1', 'u1', channel, (c) => fixes.push(c), false, true);
  assert.equal(os.watchCalls.length, 2, 'upgrade restarts watcher in sharing mode');
  settleWatch(1);
  await tick(10);
  await emitFix(1, 18.523, 73.853);
  await waitFor(() => os.bgStarted, 'background sharing after upgrade');
  assert.ok(sent.length >= 1, 'broadcasts flow once sharing');
  assert.ok(db.upserts >= 1, 'durable write once sharing');
  await svc.stopLocationTracking();
});

test('navigation watcher: 1s cadence, no distance gate', async () => {
  const { svc, os, settleWatch } = loadLocationService();
  const channel = { send: async () => {} };
  svc.startLocationTracking('s1', 'u1', channel, () => {}, false, false);
  settleWatch(0);
  svc.setNavigationMode(true);
  assert.equal(os.watchCalls.length, 2, 'nav mode restarts watcher');
  const nav = os.watchCalls[1].options;
  assert.equal(nav.accuracy, 6, 'BestForNavigation');
  assert.equal(nav.timeInterval, 1000);
  assert.equal(nav.distanceInterval, 0, 'slow movement must not suppress fixes');
  settleWatch(1);
  svc.setNavigationMode(false);
  const drive = os.watchCalls[2].options;
  assert.equal(drive.distanceInterval, 0);
  assert.equal(drive.timeInterval, 4000);
  settleWatch(2);
  await svc.stopLocationTracking();
});

test('superseded watcher resolving late removes itself, never the current one', async () => {
  const { svc, os, settleWatch, emitFix } = loadLocationService();
  const channel = { send: async () => {} };
  const fixes = [];
  // Start, then immediately restart (nav mode) before the first
  // watchPositionAsync promise resolves.
  svc.startLocationTracking('s1', 'u1', channel, (c) => fixes.push(c), false, false);
  svc.setNavigationMode(true);
  assert.equal(os.watchCalls.length, 2);
  settleWatch(1); // current watcher resolves first
  settleWatch(0); // stale watcher resolves late
  await tick(10);
  assert.equal(os.watchCalls[0].removed, true, 'stale subscription removed');
  assert.equal(os.watchCalls[1].removed, false, 'current subscription untouched');
  const before = fixes.length;
  await emitFix(0, 10, 10); // stale callback must be inert
  assert.equal(fixes.length, before, 'stale callback does not dispatch');
  await emitFix(1, 18.53, 73.86);
  assert.equal(fixes[fixes.length - 1].latitude, 18.53, 'current callback live');
  await svc.stopLocationTracking();
});

test('rejected watcher start retries and recovers', async () => {
  const { svc, os, settleWatch, emitFix } = loadLocationService();
  const fixes = [];
  svc.startLocationTracking('s1', 'u1', null, (c) => fixes.push(c), false, false);
  os.watchCalls[0].reject(new Error('native watcher failed'));
  await waitFor(() => os.watchCalls.length >= 2, 'watcher retry', 4_000);
  settleWatch(1);
  await emitFix(1, 18.54, 73.87);
  assert.equal(fixes[fixes.length - 1].latitude, 18.54);
  await svc.stopLocationTracking();
});

test('background fix feeds own puck only when foreground fixes go stale', async () => {
  const { svc, os, settleWatch, emitFix } = loadLocationService();
  const channel = { send: async () => {} };
  const fixes = [];
  svc.startLocationTracking('s1', 'u1', channel, (c) => fixes.push(c), false, true);
  settleWatch(0);
  await tick(10);
  await emitFix(0, 18.52, 73.85);
  const freshCount = fixes.length;

  const bgBody = (lat) => ({
    data: {
      locations: [
        {
          coords: { latitude: lat, longitude: 73.86, heading: 90, speed: 10, accuracy: 8 },
          mocked: false,
        },
      ],
    },
  });
  // Foreground healthy: background fix must not double-feed.
  await os.taskHandler(bgBody(18.525));
  assert.equal(fixes.length, freshCount, 'no double-feed while foreground live');

  // Foreground watcher dead for >6s: background fix moves the puck.
  const realNow = Date.now;
  Date.now = () => realNow() + 7_000;
  try {
    await os.taskHandler(bgBody(18.53));
  } finally {
    Date.now = realNow;
  }
  assert.equal(fixes.length, freshCount + 1, 'stale foreground -> bg feeds puck');
  assert.equal(fixes[fixes.length - 1].latitude, 18.53);
  await svc.stopLocationTracking();
});

test('own dead reckoning caps at 2s and tracks near-constant speed', () => {
  const dr = loadTsModule('frontend/src/utils/deadReckoning.ts');
  const fix = {
    latitude: 18.52,
    longitude: 73.85,
    speedMps: 10,
    headingDeg: 0,
    fixAtMs: 1_000_000,
  };
  const opts = { maxExtrapolateMs: 2_000, speedDecayFloor: 0.85 };
  const at1 = dr.deadReckonedPosition(fix, fix.fixAtMs + 1_000, opts);
  const at2 = dr.deadReckonedPosition(fix, fix.fixAtMs + 2_000, opts);
  const at9 = dr.deadReckonedPosition(fix, fix.fixAtMs + 9_000, opts);
  const moved1 = (at1.latitude - fix.latitude) * 110_540;
  assert.ok(moved1 > 9 && moved1 < 10.5, `~10m after 1s at 10m/s, got ${moved1}`);
  assert.equal(at9.latitude, at2.latitude, 'cap holds: no invented travel past 2s');
  // Partner defaults unchanged (10s cap, braking decay).
  const partner9 = dr.deadReckonedPosition(fix, fix.fixAtMs + 9_000);
  assert.ok(partner9.latitude > at2.latitude, 'partner extrapolation still longer');
});

test('wiring contracts: lifecycle, proximity, camera, puck', () => {
  const ctx = readSrc('frontend/src/context/AppContext.tsx');
  // Tracking starts with the session; partner only controls sharing.
  // Phase 2: sharing keyed on ANY other member; solo-waiting stays local.
  assert.ok(ctx.includes('const sharing = !!partnerId || hasOtherMembers;'), 'sharing keyed on partner/group');
  assert.ok(
    !ctx.includes('!!partnerId &&\n      (session.status'),
    'partner no longer gates the watcher'
  );
  assert.ok(ctx.includes('trackingSharingRef'), 'upgrade marker exists');
  // Distance-to-partner recomputes on MY fix, freshness untouched.
  assert.ok(ctx.includes("type: 'SET_PARTNER_PROXIMITY'"), 'proximity action wired');
  assert.ok(ctx.includes('lastProximityRef'), 'material-change guard exists');

  const map = readSrc('frontend/src/components/DriveMap.tsx');
  assert.ok(map.includes('ownMarkerPos'), 'own display position exists');
  assert.ok(map.includes('maxExtrapolateMs: 2_000'), 'own DR capped at 2s');
  assert.ok(
    map.includes('lngLat={[ownMarkerPos.longitude, ownMarkerPos.latitude]}'),
    'puck renders display position'
  );
  assert.ok(
    map.includes('center: [ownMarkerPos.longitude, ownMarkerPos.latitude]'),
    'follow camera tracks display position'
  );
  assert.ok(
    map.includes('[isNavigating, mapLoaded, hasMyLocation]'),
    'nav transition re-runs when first fix lands'
  );

  const svc = readSrc('frontend/src/services/locationService.ts');
  assert.ok(!svc.includes('distanceInterval: 5'), 'no 5m nav gate anywhere');
  assert.ok(svc.includes('OWN_FIX_STALE_MS'), 'bg watchdog bound exported');
  assert.ok(svc.includes('watcherGeneration'), 'generation guard exists');
});
