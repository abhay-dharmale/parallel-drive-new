// Parallel Drive — Meet Navigation Hardening (PR #33)
// =====================================================
// Behavioural tests for the meet/their-route state machine
// (utils/partnerRoute) and the routing-service races, plus a few
// source contracts for wiring that has no pure seam. Each block
// names the audit defect / case it pins (meet-navigation-audit.md).

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

const {
  partnerFreshness,
  partnerPuckVisible,
  meetEntryBlock,
  makeFetchedFor,
  tagMatchesDestination,
  decidePartnerRouteFetch,
  retryDelayMs,
  createArrivalLatch,
  navAfterDestinationChange,
  navAfterModeExit,
  resolveBackAction,
  externalMapsUrl,
  meetChipText,
  theirsChipText,
  parseJourneyIntent,
} = require('../frontend/src/utils/partnerRoute.ts');

const ME = { latitude: 18.52, longitude: 73.8567 };
const PARTNER = { latitude: 18.53, longitude: 73.8667 };
const DEST = { lat: 18.6, lng: 73.9, name: 'Dest' };
const DEST2 = { lat: 18.7, lng: 73.95, name: 'Dest2' };
const NOW = 1_700_000_000_000;

describe('freshness single truth (D3, cases #8/#9)', () => {
  test('live → stale → paused → offline thresholds', () => {
    assert.equal(partnerFreshness(NOW, NOW), 'live');
    assert.equal(partnerFreshness(NOW - 15_000, NOW), 'live');
    assert.equal(partnerFreshness(NOW - 15_001, NOW), 'stale');
    assert.equal(partnerFreshness(NOW - 60_001, NOW), 'paused');
    assert.equal(partnerFreshness(NOW - 120_001, NOW), 'offline');
    assert.equal(partnerFreshness(null, NOW), 'none');
  });
  test('puck hides after 2 min even with a location (memo-dead hide fixed)', () => {
    assert.equal(partnerPuckVisible(true, NOW - 119_000, NOW), true);
    assert.equal(partnerPuckVisible(true, NOW - 121_000, NOW), false);
    assert.equal(partnerPuckVisible(false, NOW, NOW), false);
    assert.equal(partnerPuckVisible(true, null, NOW), false);
  });
});

describe('entry gate (D7, cases #3/#4)', () => {
  const base = { partnerLocation: PARTNER, myLocation: ME, partnerLastFixAt: NOW, now: NOW };
  test('all fixes fresh → allowed', () => assert.equal(meetEntryBlock(base), null));
  test('no partner fix → blocked', () =>
    assert.equal(meetEntryBlock({ ...base, partnerLocation: null }), 'no-partner-fix'));
  test('no own GPS → blocked (no fake origin, D12)', () =>
    assert.equal(meetEntryBlock({ ...base, myLocation: null }), 'no-my-fix'));
  test('partner offline → blocked', () =>
    assert.equal(meetEntryBlock({ ...base, partnerLastFixAt: NOW - 200_000 }), 'partner-offline'));
  test('partner quiet >60s → blocked as stale', () =>
    assert.equal(meetEntryBlock({ ...base, partnerLastFixAt: NOW - 90_000 }), 'partner-stale'));
});

describe('fetch decision: throttle + trailing edge (D6, cases #5/#6/#44)', () => {
  const last = makeFetchedFor({
    mode: 'meet', origin: ME, partner: PARTNER, destination: DEST, fetchedAt: NOW,
  });
  const movedPartner = { latitude: PARTNER.latitude + 0.002, longitude: PARTNER.longitude }; // ~222m
  test('initial fetch', () => {
    assert.deepEqual(
      decidePartnerRouteFetch({ mode: 'meet', last: null, me: ME, partner: PARTNER, destination: DEST, now: NOW }),
      { action: 'fetch', reason: 'initial' }
    );
  });
  test('no movement → skip', () => {
    assert.equal(
      decidePartnerRouteFetch({ mode: 'meet', last, me: ME, partner: PARTNER, destination: DEST, now: NOW + 60_000 }).action,
      'skip'
    );
  });
  test('moved inside throttle → wait with trailing delay (not dropped)', () => {
    const d = decidePartnerRouteFetch({
      mode: 'meet', last, me: ME, partner: movedPartner, destination: DEST, now: NOW + 5_000,
    });
    assert.deepEqual(d, { action: 'wait', retryInMs: 10_000 });
  });
  test('moved after throttle → fetch', () => {
    assert.equal(
      decidePartnerRouteFetch({ mode: 'meet', last, me: ME, partner: movedPartner, destination: DEST, now: NOW + 15_000 }).action,
      'fetch'
    );
  });
  test('destination change bypasses throttle (set/change/clear)', () => {
    for (const destination of [DEST2, null]) {
      assert.deepEqual(
        decidePartnerRouteFetch({ mode: 'meet', last, me: ME, partner: PARTNER, destination, now: NOW + 1_000 }),
        { action: 'fetch', reason: 'destination' }
      );
    }
  });
  test('theirs mode gets the same 15s floor (L3)', () => {
    const lastTheirs = makeFetchedFor({
      mode: 'theirs', origin: PARTNER, partner: PARTNER, destination: DEST, fetchedAt: NOW,
    });
    assert.equal(
      decidePartnerRouteFetch({ mode: 'theirs', last: lastTheirs, me: ME, partner: movedPartner, destination: DEST, now: NOW + 6_000 }).action,
      'wait'
    );
  });
  test('coarse own fix alone does not refetch (case #30)', () => {
    const jumpedMe = { latitude: ME.latitude + 0.002, longitude: ME.longitude };
    assert.equal(
      decidePartnerRouteFetch({
        mode: 'meet', last, me: jumpedMe, partner: PARTNER, destination: DEST,
        now: NOW + 60_000, myAccuracyMeters: 500,
      }).action,
      'skip'
    );
    assert.equal(
      decidePartnerRouteFetch({
        mode: 'meet', last, me: jumpedMe, partner: PARTNER, destination: DEST,
        now: NOW + 60_000, myAccuracyMeters: 10,
      }).action,
      'fetch'
    );
  });
  test('retry backoff grows and caps (D2)', () => {
    assert.deepEqual([1, 2, 3, 4, 9].map(retryDelayMs), [5000, 10000, 20000, 30000, 30000]);
  });
});

describe('fetched-for tag + chip honesty (D4, cases #12-#15)', () => {
  const tag = makeFetchedFor({
    mode: 'meet', origin: ME, partner: PARTNER, destination: DEST, fetchedAt: NOW,
  });
  test('tag matches only its own destination', () => {
    assert.equal(tagMatchesDestination(tag, DEST), true);
    assert.equal(tagMatchesDestination(tag, DEST2), false);
    assert.equal(tagMatchesDestination(tag, null), false);
    const noDestTag = makeFetchedFor({
      mode: 'meet', origin: ME, partner: PARTNER, destination: null, fetchedAt: NOW,
    });
    assert.equal(tagMatchesDestination(noDestTag, null), true);
    assert.equal(tagMatchesDestination(noDestTag, DEST), false);
  });
  test('chip never re-labels old numbers under a new destination', () => {
    const text = meetChipText({
      partnerName: 'Asha', status: 'ready', durationSeconds: 1800,
      distanceMeters: 20000, detourSeconds: 300, hasDestination: true,
      tagCurrent: false, lastSeenLabel: null,
    });
    assert.ok(!text.includes('30 min'), text);
    assert.ok(text.includes('Updating'), text);
  });
  test('chip states: via, meeting, error-retry, stale-paused, together', () => {
    const base = {
      partnerName: 'Asha', durationSeconds: 1800, distanceMeters: 20000,
      detourSeconds: 300, tagCurrent: true, lastSeenLabel: null,
    };
    assert.equal(
      meetChipText({ ...base, status: 'ready', hasDestination: true }),
      'Via Asha · total 30 min · 20.0 km (+5 min detour)'
    );
    assert.equal(
      meetChipText({ ...base, status: 'ready', hasDestination: false }),
      'Meeting Asha · 30 min · 20.0 km away'
    );
    assert.ok(meetChipText({ ...base, status: 'error', hasDestination: false }).includes('tap to retry'));
    assert.ok(
      meetChipText({ ...base, status: 'stale', hasDestination: false, lastSeenLabel: 'last seen 2m ago' })
        .includes('route paused')
    );
    assert.equal(
      meetChipText({ ...base, status: 'together', hasDestination: false }),
      'Together with Asha'
    );
    assert.ok(
      theirsChipText({
        partnerName: 'Asha', status: 'error', durationSeconds: null,
        distanceMeters: null, tagCurrent: false, lastSeenLabel: null,
      }).includes('tap to retry')
    );
  });
});

describe('arrival/met latch (D8, cases #24/#27)', () => {
  test('sustained <50m for 10s latches; brief pass-through does not', () => {
    const latch = createArrivalLatch();
    assert.equal(latch.push(30, NOW), false);
    assert.equal(latch.push(30, NOW + 5_000), false);
    assert.equal(latch.push(200, NOW + 6_000), false); // left again
    assert.equal(latch.push(30, NOW + 7_000), false);
    assert.equal(latch.push(30, NOW + 17_000), true);
  });
  test('hysteresis: stays met through GPS wander, releases beyond 150m', () => {
    const latch = createArrivalLatch();
    latch.push(20, NOW);
    assert.equal(latch.push(20, NOW + 10_000), true);
    assert.equal(latch.push(90, NOW + 15_000), true);
    assert.equal(latch.push(160, NOW + 20_000), false);
  });
  test('null distance never latches', () => {
    const latch = createArrivalLatch();
    assert.equal(latch.push(null, NOW), false);
    assert.equal(latch.push(null, NOW + 60_000), false);
  });
});

describe('navigation consequences (D1/D4, cases #15/#16/#21/#22)', () => {
  test('destination clear: direct nav stops, meet nav retargets to partner', () => {
    assert.equal(navAfterDestinationChange({ isNavigating: true, mode: 'none', nextDestination: null }), 'stop');
    assert.equal(navAfterDestinationChange({ isNavigating: true, mode: 'theirs', nextDestination: null }), 'stop');
    assert.equal(navAfterDestinationChange({ isNavigating: true, mode: 'meet', nextDestination: null }), 'retarget');
  });
  test('destination set/change while navigating retargets', () => {
    assert.equal(navAfterDestinationChange({ isNavigating: true, mode: 'none', nextDestination: DEST2 }), 'retarget');
    assert.equal(navAfterDestinationChange({ isNavigating: true, mode: 'meet', nextDestination: DEST2 }), 'retarget');
    assert.equal(navAfterDestinationChange({ isNavigating: false, mode: 'none', nextDestination: null }), 'continue');
  });
  test('exiting meet while navigating: retarget direct or stop', () => {
    assert.equal(navAfterModeExit({ isNavigating: true, exitingMode: 'meet', hasDestination: true }), 'retarget');
    assert.equal(navAfterModeExit({ isNavigating: true, exitingMode: 'meet', hasDestination: false }), 'stop');
    assert.equal(navAfterModeExit({ isNavigating: true, exitingMode: 'theirs', hasDestination: false }), 'continue');
  });
});

describe('android back unwinding (D9, case #39)', () => {
  const base = {
    endConfirmOpen: false, panelOpen: false, mode: 'none',
    isNavigating: false, navMinimized: false, activeTab: 'drive',
  };
  test('panel → meet → minimise → music → end-confirm', () => {
    assert.equal(resolveBackAction({ ...base, panelOpen: true, mode: 'meet' }), 'close-panel');
    assert.equal(resolveBackAction({ ...base, mode: 'meet', isNavigating: true }), 'exit-partner-mode');
    assert.equal(resolveBackAction({ ...base, mode: 'theirs' }), 'exit-partner-mode');
    assert.equal(resolveBackAction({ ...base, isNavigating: true }), 'minimise-nav');
    assert.equal(resolveBackAction({ ...base, activeTab: 'music' }), 'drive-tab');
    assert.equal(resolveBackAction(base), 'open-end-confirm');
    assert.equal(resolveBackAction({ ...base, endConfirmOpen: true, mode: 'meet' }), 'close-end-confirm');
  });
});

describe('external maps privacy (D11, case #33)', () => {
  const exactPartner = { latitude: 18.530123, longitude: 73.866789 };
  test('meet + destination: rounded waypoint, via stop preserved', () => {
    const url = externalMapsUrl({ platform: 'android', mode: 'meet', destination: DEST, partnerLocation: exactPartner });
    assert.ok(url.includes('waypoints=18.53,73.867'), url);
    assert.ok(url.includes(`destination=${DEST.lat},${DEST.lng}`), url);
    assert.ok(!url.includes('18.530123') && !url.includes('73.866789'), url);
  });
  test('meet, no destination: rounded partner destination (both platforms)', () => {
    for (const platform of ['android', 'ios']) {
      const url = externalMapsUrl({ platform, mode: 'meet', destination: null, partnerLocation: exactPartner });
      assert.ok(url.includes('18.53,73.867'), url);
      assert.ok(!url.includes('530123'), url);
    }
  });
  test('no target → null; destination-only unchanged', () => {
    assert.equal(externalMapsUrl({ platform: 'android', mode: 'none', destination: null, partnerLocation: null }), null);
    assert.ok(
      externalMapsUrl({ platform: 'ios', mode: 'none', destination: DEST, partnerLocation: exactPartner })
        .includes(`daddr=${DEST.lat},${DEST.lng}`)
    );
  });
});

describe('persisted journey intent (D14, case #35)', () => {
  const raw = JSON.stringify({
    version: 1, sessionId: 's1', mode: 'meet',
    isNavigating: true, navMinimized: false, savedAt: NOW,
  });
  test('restores only for the same session, validates shape', () => {
    assert.equal(parseJourneyIntent(raw, 's1').mode, 'meet');
    assert.equal(parseJourneyIntent(raw, 'other'), null);
    assert.equal(parseJourneyIntent('not json', 's1'), null);
    assert.equal(parseJourneyIntent(null, 's1'), null);
    assert.equal(
      parseJourneyIntent(JSON.stringify({ version: 1, sessionId: 's1', mode: 'bogus', isNavigating: true, navMinimized: false }), 's1'),
      null
    );
  });
});

// ── Routing service behaviour (mocked fetch) ────────────────────────

const routing = require('../frontend/src/services/routingService.ts');

function osrmResponse(distance = 5000, duration = 600) {
  return {
    ok: true,
    json: async () => ({
      code: 'Ok',
      routes: [{
        distance, duration,
        geometry: { type: 'LineString', coordinates: [[73.85, 18.52], [73.9, 18.6]] },
        legs: [{ summary: 'Main Rd', steps: [{
          name: 'Main Rd', distance, duration,
          maneuver: { type: 'depart', location: [73.85, 18.52] },
        }] }],
      }],
    }),
  };
}
const emptyValhalla = { ok: true, json: async () => ({}) };

describe('routingService races and fallbacks (D5, L4/L5, case #26/#43)', () => {
  test('cache-hit fetch aborts the slow superseded fetch', async () => {
    const destA = { latitude: 19.01, longitude: 74.01 };
    const destB = { latitude: 19.02, longitude: 74.02 };
    let releaseSlow;
    const slow = new Promise((resolve) => { releaseSlow = resolve; });
    let phase = 'prime';
    global.fetch = async (url, opts) => {
      const isValhalla = String(url).includes('valhalla');
      if (phase === 'slow' && isValhalla) return slow;
      return isValhalla ? emptyValhalla : osrmResponse();
    };
    // Prime the cache for destB.
    const primed = await routing.fetchDrivingRoute(ME, destB, { purpose: 'meet', partnerPoint: 'destination' });
    assert.ok(primed);
    // Start a slow fetch for destA, then a cache-hit fetch for destB.
    phase = 'slow';
    const slowPromise = routing.fetchDrivingRoute(ME, destA, { purpose: 'meet', partnerPoint: 'destination' });
    phase = 'prime';
    const hit = await routing.fetchDrivingRoute(ME, destB, { purpose: 'meet', partnerPoint: 'destination' });
    assert.ok(hit, 'cache hit returns');
    releaseSlow(emptyValhalla);
    const slowResult = await slowPromise;
    assert.equal(slowResult, null, 'superseded slow fetch must not apply after cache hit');
  });

  test('zero-length newest request supersedes in-flight (arrival)', async () => {
    let releaseSlow;
    const slow = new Promise((resolve) => { releaseSlow = resolve; });
    let first = true;
    global.fetch = async (url) => {
      if (first && String(url).includes('valhalla')) { first = false; return slow; }
      return String(url).includes('valhalla') ? emptyValhalla : osrmResponse();
    };
    const slowPromise = routing.fetchDrivingRoute(
      ME, { latitude: 19.11, longitude: 74.11 }, { purpose: 'meet', partnerPoint: 'destination' }
    );
    const zero = await routing.fetchDrivingRoute(ME, ME, { purpose: 'meet', partnerPoint: 'destination' });
    assert.equal(zero.distanceMeters, 0);
    releaseSlow(emptyValhalla);
    assert.equal(await slowPromise, null);
  });

  test('unparseable Valhalla trip falls back to OSRM (case #26)', async () => {
    global.fetch = async (url) => {
      if (String(url).includes('valhalla')) {
        return {
          ok: true,
          json: async () => ({
            trip: {
              summary: { length: 0, time: 0 },
              legs: [{ shape: '??', maneuvers: [], summary: { length: 0, time: 0 } }],
            },
          }),
        };
      }
      return osrmResponse(7000, 700);
    };
    const res = await routing.fetchDrivingRoute(
      ME, { latitude: 19.21, longitude: 74.21 }, { purpose: 'meet', partnerPoint: 'destination' }
    );
    assert.ok(res, 'OSRM fallback produced a route');
    assert.equal(res.distanceMeters, 7000);
  });

  test('partner requests ask for no alternates (L4)', async () => {
    const bodies = [];
    const urls = [];
    global.fetch = async (url, opts) => {
      urls.push(String(url));
      if (opts?.body) bodies.push(JSON.parse(opts.body));
      return String(url).includes('valhalla') ? emptyValhalla : osrmResponse();
    };
    await routing.fetchDrivingRoute(
      ME, { latitude: 19.31, longitude: 74.31 },
      { purpose: 'meet', via: PARTNER, partnerPoint: 'via' }
    );
    assert.equal(bodies.length, 1, 'single provider first');
    assert.ok(!('alternates' in bodies[0]), 'no Valhalla alternates for via journey');
    assert.ok(urls.every((u) => !u.includes('alternatives=')), 'no OSRM alternatives');
  });

  test('cache is purpose-isolated (L5)', async () => {
    let osrmCalls = 0;
    global.fetch = async (url) => {
      if (String(url).includes('valhalla')) return emptyValhalla;
      osrmCalls += 1;
      return osrmResponse();
    };
    const dest = { latitude: 19.41, longitude: 74.41 };
    await routing.fetchDrivingRoute(ME, dest, { purpose: 'meet', partnerPoint: 'destination' });
    await routing.fetchDrivingRoute(ME, dest, { purpose: 'destination' });
    assert.equal(osrmCalls, 2, 'meet cache entry must not serve destination request');
  });

  test('cancelPendingRouteRequest invalidates in-flight generation', async () => {
    let releaseSlow;
    const slow = new Promise((resolve) => { releaseSlow = resolve; });
    let first = true;
    global.fetch = async (url) => {
      if (first && String(url).includes('valhalla')) { first = false; return slow; }
      return String(url).includes('valhalla') ? emptyValhalla : osrmResponse();
    };
    const pending = routing.fetchDrivingRoute(
      ME, { latitude: 19.51, longitude: 74.51 }, { purpose: 'partner', partnerPoint: 'origin' }
    );
    routing.cancelPendingRouteRequest('partner');
    releaseSlow(emptyValhalla);
    assert.equal(await pending, null);
  });
});

describe('wiring contracts (D1/D2/D3/D12/D13/D14 + redundancies)', () => {
  const screen = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
  const hook = readSrc('frontend/src/hooks/usePartnerRoute.ts');
  const ctx = readSrc('frontend/src/context/AppContext.tsx');

  test('navigation consumes the journey; meet has a Start button without destination', () => {
    assert.ok(screen.includes("journeyKind === 'meet'"));
    assert.ok(screen.includes('Start Navigation to ${activePartnerName}'));
    assert.ok(screen.includes('Start Navigation via ${activePartnerName}'));
    assert.ok(screen.includes('routeGeometry={journeyKind === \'meet\' ? null : activeRouteGeometry}'),
      'no competing blue line in meet');
  });
  test('error + retry + trailing + generation in the shared hook', () => {
    assert.ok(hook.includes('retryDelayMs(failuresRef.current)'));
    assert.ok(hook.includes('trailingTimerRef'));
    assert.ok(hook.includes('generation !== generationRef.current'));
    assert.ok(hook.includes('cancelPendingRouteRequest(purpose)'));
    assert.ok(screen.includes('meet.retry') && screen.includes('theirs.retry'));
  });
  test('no fabricated origin (D12)', () => {
    assert.ok(!screen.includes("payload: { latitude: 18.5204, longitude: 73.8567 }"));
    assert.ok(screen.includes('locationDenied'));
  });
  test('unseen fetching paused; intent persisted (D13/D14)', () => {
    assert.ok(screen.includes('partnerFetchEnabled'));
    assert.ok(screen.includes('saveJourneyIntent({'));
    assert.ok(screen.includes('getJourneyIntent(sessionId)'));
  });
  test('PARTNER_DISCONNECTED is dispatched; dead destination_changed gone', () => {
    assert.ok(ctx.split("type: 'PARTNER_DISCONNECTED'").length - 1 >= 3,
      'reducer case + timer + heartbeat dispatch sites');
    assert.ok(!ctx.includes("event: 'destination_changed'"));
    assert.ok(!ctx.includes('broadcastDestinationChange'));
    assert.ok(!ctx.includes('UPDATE_PARTNER_PROXIMITY'));
  });
  test('dead components and imports annihilated', () => {
    for (const gone of ['DestinationModule', 'DestinationSheet', 'PartnerCard']) {
      assert.ok(!fs.existsSync(path.join(repoRoot, 'frontend/src/components', `${gone}.tsx`)), gone);
    }
    assert.ok(!screen.includes('TwoPointsThreadVisual'));
    assert.ok(!screen.includes('smoothedDistance'), 'double smoothing removed');
  });
  test('RoutePurpose is a closed union', () => {
    const rs = readSrc('frontend/src/services/routingService.ts');
    assert.ok(rs.includes("| 'meet'"));
    assert.ok(!rs.includes("| 'partner' | string"));
  });
});
