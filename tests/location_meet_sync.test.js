const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

test('Location Sharing + Meet Nav + Sync Tightening Contracts (PR #21)', async (t) => {
  await t.test('A1. Tracking lifecycle is reactive: state (not reconcile timing) starts the watcher', () => {
    const ctx = readSrc('frontend/src/context/AppContext.tsx');
    assert.ok(ctx.includes('Reactive location-tracking lifecycle'), 'lifecycle effect exists');
    assert.ok(ctx.includes('trackingSessionRef'), 'already-started marker exists');
    assert.ok(
      ctx.includes("session.status === 'active' || session.status === 'waiting'"),
      'effect covers active and waiting-with-partner sessions'
    );
    // Start is called from BOTH reconcile (kept, idempotent) and the effect.
    const starts = ctx.split('locationService.startLocationTracking(').length - 1;
    assert.ok(starts >= 2, 'startLocationTracking has the reconcile + effect call sites');
    assert.ok(
      ctx.includes('if (!session && trackingSessionRef.current)'),
      'session clear stops tracking from the same choke point'
    );
    assert.ok(ctx.includes('handleMyLocationUpdate'), 'shared location callback feeds state');
  });

  await t.test('A2. Heartbeat polls session_locations as the broadcast-loss fallback', () => {
    const ctx = readSrc('frontend/src/context/AppContext.tsx');
    assert.ok(ctx.includes('Persisted-location poll'), 'poll block exists in the heartbeat');
    const selects = ctx.split(".from('session_locations')").length - 1;
    assert.ok(selects >= 2, 'session_locations is read by reconcile AND the heartbeat poll');
    assert.ok(ctx.includes('lastPartnerFixAtRef'), 'broadcast watermark ref exists');
    assert.ok(
      ctx.includes('rowTs > lastPartnerFixAtRef.current'),
      'poll only dispatches rows newer than the last broadcast fix'
    );
    assert.ok(ctx.includes('applyPartnerFix(locRow.latitude, locRow.longitude'), 'poll feeds the shared fix path');
    assert.ok(
      ctx.includes('applyPartnerFix(partLat, partLng'),
      'broadcast handler feeds the same shared fix path'
    );
  });

  await t.test('A3. Partner fixes are buffered even before PARTNER_CONNECTED lands', () => {
    const ctx = readSrc('frontend/src/context/AppContext.tsx');
    assert.ok(ctx.includes('partnerLocation: {'), 'standalone partnerLocation lives in state');
    assert.ok(ctx.includes('const buffered = {'), 'reducer builds the buffered fix');
    assert.ok(ctx.includes('partnerLocation: buffered'), 'SET_PARTNER_LOCATION always writes the buffer');
    assert.ok(
      ctx.includes('state.partnerLocation?.proximity'),
      'PARTNER_CONNECTED adopts the buffered proximity'
    );
    assert.ok(ctx.includes('partnerLocation: null'), 'buffer cleared with the session');
  });

  await t.test('A4. partner_joined broadcast wakes the creator into reconcile immediately', () => {
    const join = readSrc('frontend/src/screens/JoinScreen.tsx');
    assert.ok(join.includes("event: 'partner_joined'"), 'joiner broadcasts partner_joined');
    const ctx = readSrc('frontend/src/context/AppContext.tsx');
    assert.ok(
      ctx.includes("channel.on('broadcast', { event: 'partner_joined' }"),
      'creator handles partner_joined'
    );
    const handlerIdx = ctx.indexOf("event: 'partner_joined'");
    const after = ctx.slice(handlerIdx, handlerIdx + 600);
    // Phase 2: debounced membership reconcile (join bursts in group drives).
    assert.ok(after.includes('reconcileMembership()'), 'handler reconciles at once');
    assert.ok(after.includes('sourceUserId === userRef.current?.id'), 'own broadcast ignored');
  });

  await t.test('A5. Returning to foreground rebuilds a dead realtime channel', () => {
    const ctx = readSrc('frontend/src/context/AppContext.tsx');
    assert.ok(ctx.includes("RNAppState.addEventListener('change'"), 'AppState listener registered');
    // PR-2: terminal-state detection moved to the pure decision
    // table; 'joined' is no longer trusted (zombie socket).
    const util = readSrc('frontend/src/services/syncRecovery.ts');
    assert.ok(util.includes("input.channelState === 'closed'"), 'closed channels are detected');
    assert.ok(util.includes("input.channelState === 'errored'"), 'errored channels are detected');
    assert.ok(ctx.includes('foregroundResyncDecision({'), 'foreground resyncs always');
    assert.ok(
      ctx.includes('setupChannelRef.current?.(sessionId, userId)'),
      'recovery re-runs channel setup (whose SUBSCRIBED callback reconciles)'
    );
  });

  await t.test('A6. Migration adds sessions to the realtime publication, idempotently', () => {
    const sql = readSrc('supabase/migrations/20261209_sessions_realtime_publication.sql');
    assert.ok(sql.includes('pg_publication_tables'), 'membership is checked before altering');
    assert.ok(
      sql.includes('ALTER PUBLICATION supabase_realtime ADD TABLE public.sessions'),
      'sessions joins the publication'
    );
    assert.ok(sql.includes('DO $$'), 'guarded DO block (idempotent)');
  });

  await t.test('A7. Battery ask is state-aware and throttled to once per 24h', () => {
    const svc = readSrc('frontend/src/services/batteryExemption.ts');
    assert.ok(svc.includes("from 'expo-battery'"), 'expo-battery is used');
    assert.ok(svc.includes('isBatteryOptimizationEnabledAsync'), 'actual whitelist state is checked');
    assert.ok(svc.includes('ASK_THROTTLE_MS = 24 * 60 * 60 * 1000'), '24h throttle');
    assert.ok(svc.includes("setItem(BATTERY_EXEMPTION_ASKED_KEY, String(Date.now()))"), 'timestamp recorded');
    assert.ok(
      svc.indexOf('isBatteryOptimizationEnabledAsync') < svc.indexOf('sendIntent'),
      'state check gates the intent'
    );
    const pkg = readSrc('frontend/package.json');
    assert.ok(pkg.includes('"expo-battery"'), 'expo-battery is a dependency');
  });

  await t.test('B. Meet navigation: via routing in both engines, mode state, amber map layer', () => {
    const routing = readSrc('frontend/src/services/routingService.ts');
    assert.ok(routing.includes('via?: Coordinate'), 'FetchRouteOptions carries the via stop');
    assert.ok(
      routing.includes('${via.longitude},${via.latitude}'),
      'OSRM path threads the via coordinate into the request'
    );
    assert.ok(
      routing.includes('...(via ? [{ lat: via.latitude, lon: via.longitude }] : [])'),
      'Valhalla locations array carries the via stop'
    );
    assert.ok(routing.includes('makeCacheKey(effectiveOrigin, effectiveDestination, via, purpose, partnerPoint)'), 'cache key separates via journeys (and purpose, PR #33)');

    const screen = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
    const partnerUtil = readSrc('frontend/src/utils/partnerRoute.ts');
    assert.ok(partnerUtil.includes("export type PartnerMapMode = 'none' | 'theirs' | 'meet'"), 'mutually exclusive mode state (PR #33: shared type)');
    // PR #32: the top-center partner action bar was annihilated;
    // the partner action sheet is the one entry path for both actions.
    assert.ok(screen.includes('partnerSheetOpen'), 'partner sheet state');
    assert.ok(!screen.includes('partnerBarOpen'), 'old partner action bar state is gone');
    const actionBar = readSrc('frontend/src/components/MapActionBar.tsx');
    assert.ok(actionBar.includes('Navigate to ${name}'), 'sheet offers navigate-to-partner');
    assert.ok(actionBar.includes('Their route'), 'sheet keeps the PR #19 partner-route view');
    const hook = readSrc('frontend/src/hooks/usePartnerRoute.ts');
    assert.ok(hook.includes("purpose: 'meet'"), 'meet fetches use their own routing purpose');
    assert.ok(hook.includes('via: { latitude: partnerPoint.latitude, longitude: partnerPoint.longitude }'), 'partner is the via stop when a destination exists');
    assert.ok(partnerUtil.includes('Meeting ${name}'), 'no-destination meet chip copy');
    assert.ok(partnerUtil.includes('Via ${name}'), 'via meet chip copy');
    assert.ok(partnerUtil.includes('min detour'), 'detour is surfaced when known');
    assert.ok(screen.includes('meetRouteGeometry={'), 'meet geometry reaches the map');
    assert.ok(screen.includes('onPress={handlePartnerPress}'), 'partner card opens the sheet too');

    const map = readSrc('frontend/src/components/DriveMap.tsx');
    assert.ok(map.includes('meetRouteGeometry'), 'DriveMap accepts the meet geometry');
    assert.ok(map.includes('id="meet-route-source"'), 'meet route has its own source');
    assert.ok(map.includes("'line-color': '#F59E0B'"), 'meet route is amber');
    assert.ok(map.includes('partnerIsMeetStop'), 'puck stop-badge state is wired');
  });

  await t.test('C. Proximity smoothing: helpers, wiring, and display buckets', () => {
    const util = readSrc('frontend/src/utils/proximitySmoothing.ts');
    assert.ok(util.includes('export function createPositionSmoother'), 'smoother factory exported');
    assert.ok(util.includes('export function formatDistanceDisplay'), 'display formatter exported');
    assert.ok(util.includes('export function bucketDistanceMeters'), 'bucket helper exported');
    assert.ok(util.includes('const REJECT_ACCURACY_METERS = 65'), 'coarse-fix rejection threshold');
    assert.ok(util.includes('const EMA_ALPHA = 0.35'), 'EMA damping factor');

    const ctx = readSrc('frontend/src/context/AppContext.tsx');
    assert.ok(ctx.includes('createPositionSmoother'), 'AppContext builds the smoothers');
    assert.ok(ctx.includes('partnerProximitySmootherRef'), 'partner fixes are smoothed');
    assert.ok(ctx.includes('myProximitySmootherRef'), 'own fixes are smoothed');
    assert.ok(ctx.includes('calculateProximity('), 'proximity computed from the smoothed points');

    // PR #39: hero distance retired with the partner card redesign;
    // bucketing now lives in driveScreenFormat's gap distance.
    const fmt = readSrc('frontend/src/utils/driveScreenFormat.ts');
    assert.ok(fmt.includes('Math.round(distanceMeters / 5) * 5'), 'partner gap distance is bucketed');
    assert.ok(fmt.includes("'Together · <25 m'"), 'together range renders as <25');

    // Functional: the buckets and the damping actually behave.
    const {
      createPositionSmoother,
      formatDistanceDisplay,
    } = require('../frontend/src/utils/proximitySmoothing.ts');
    assert.equal(formatDistanceDisplay(null), '—');
    assert.equal(formatDistanceDisplay(10), 'Together · <25 m');
    assert.equal(formatDistanceDisplay(47), '45 m');
    assert.equal(formatDistanceDisplay(253), '250 m');
    assert.equal(formatDistanceDisplay(1400), '1.4 km');

    // Stationary wander: fixes alternating ±22m around a point must
    // smooth to well inside the raw swing.
    const smoother = createPositionSmoother();
    let out = null;
    for (let i = 0; i < 12; i++) {
      out = smoother.push({
        latitude: 18.52 + (i % 2 === 0 ? 0.0002 : -0.0002),
        longitude: 73.8567,
        accuracy: 10,
        timestamp: 1_000_000 + i * 4000,
      });
    }
    assert.ok(Math.abs(out.latitude - 18.52) < 0.00012, 'smoothed point stays near the true position');

    // A coarse fix is rejected while a good fix is fresh…
    const s2 = createPositionSmoother();
    const good = s2.push({ latitude: 18.52, longitude: 73.8567, accuracy: 8, timestamp: 5_000_000 });
    const afterCoarse = s2.push({ latitude: 18.53, longitude: 73.8667, accuracy: 120, timestamp: 5_004_000 });
    assert.deepEqual(afterCoarse, good, 'coarse fix cannot drag the point while a good fix is fresh');
    // …but is accepted once the good fix ages out of the window.
    const afterAged = s2.push({ latitude: 18.53, longitude: 73.8667, accuracy: 120, timestamp: 5_020_000 });
    assert.notDeepEqual(afterAged, good, 'coarse fix is accepted after the good-fix window expires');
  });

  await t.test('D. Music sync tightening: 1s tick, narrower drift bands, 2s cooldown', () => {
    const ctx = readSrc('frontend/src/context/AppContext.tsx');
    assert.ok(ctx.includes('tickIntervalMs(connectionQualityRef.current)'), 'tick interval is quality-aware (1s live, PR #40)');
    // PR #42: bands moved into syncTiming.driftCorrection — YouTube
    // 400 / Spotify 600 base dead-bands (jitter-widened), native
    // rate-nudges small drift and seeks past 900ms.
    const syncTiming = readSrc('frontend/src/services/music/syncTiming.ts');
    assert.ok(syncTiming.includes('? 400') && syncTiming.includes(': 600'), 'YouTube 400 / Spotify 600 steady base bands');
    assert.ok(syncTiming.includes('NATIVE_SEEK_MS = 900'), 'native seek threshold');
    assert.ok(ctx.includes('driftCorrection({'), 'tick handler uses the policy');
    assert.ok(
      ctx.includes('correctionCooldownMs = settling ? 1000 : 2000'),
      'correction cooldown 1s settling / 2s steady'
    );
    // Spotify Connect position polling already sits at the 1.5s floor —
    // it must NOT be tightened further (API rate limits).
    const spotify = readSrc('frontend/src/services/music/SpotifyProvider.ts');
    assert.ok(spotify.includes('}, 1500);'), 'Spotify Connect poll stays at 1500ms');
  });

  await t.test('E. navigation_ended: broadcast helper, partner handler, and genuine send points', () => {
    const ctx = readSrc('frontend/src/context/AppContext.tsx');
    assert.ok(ctx.includes('export function broadcastNavigationEnded'), 'broadcast helper exported');
    assert.ok(ctx.includes("event: 'navigation_ended'"), 'event name on the wire');
    assert.ok(
      ctx.includes("channel.on('broadcast', { event: 'navigation_ended' }"),
      'partner handler registered'
    );
    const handlerIdx = ctx.indexOf("event: 'navigation_ended' }");
    const handler = ctx.slice(handlerIdx, handlerIdx + 1400);
    assert.ok(handler.includes("title: 'Navigation Ended'"), 'notification title');
    assert.ok(handler.includes('arrived at ${destinationName}'), 'arrival copy names the destination');
    assert.ok(handler.includes('ended navigation'), 'stopped copy');
    assert.ok(handler.includes('!isFromPartner(byUserId)'), 'only the paired partner can trigger it (audit F7; own broadcasts ignored a fortiori)');

    const screen = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
    const sends = screen.split('broadcastNavigationEnded(').length - 1;
    assert.ok(sends >= 2, 'sent from arrival AND the stop path');
    assert.ok(screen.includes("'arrived',"), 'arrival send point');
    assert.ok(screen.includes("reason: 'stopped' | 'arrived' = 'stopped'"), 'stop send point');
    assert.ok(
      screen.includes('navAfterDestinationChange({'),
      'destination clear while navigating routes through the one consequence handler (PR #33)'
    );
  });
});
