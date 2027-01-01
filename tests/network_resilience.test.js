const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

test('Network + GPS Resilience Contracts (PR #22)', async (t) => {
  await t.test('A. Partner staleness: watermark mirrored to state, 15s stale threshold, last-seen copy, dimmed puck', () => {
    const ctx = readSrc('frontend/src/context/AppContext.tsx');
    assert.ok(ctx.includes('partnerLastFixAt: number | null'), 'partnerLastFixAt lives in state');
    assert.ok(ctx.includes('SET_PARTNER_LAST_FIX_AT'), 'watermark mirror action exists');
    assert.ok(ctx.includes('advancePartnerFixWatermark'), 'single watermark helper exists');
    assert.ok(
      ctx.includes('if (fixAt === null) return;'),
      'live broadcast advances the watermark'
    );
    // Phase 2: catch-up/poll rows are parsed per member; the legacy
    // partner row still advances the partner watermark in both paths.
    const rowAdvances = ctx.split('advancePartnerFixWatermark(fixAt)').length - 1;
    assert.ok(rowAdvances >= 2, 'reconcile catch-up AND heartbeat poll advance the watermark');

    const screen = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
    const partnerUtil = readSrc('frontend/src/utils/partnerRoute.ts');
    assert.ok(
      partnerUtil.includes('PARTNER_STALE_MS = 15_000'),
      'stale threshold is 15s of fix age (PR #33: one freshness truth)'
    );
    assert.ok(/partnerFreshness\(\s*partnerLastFixAt,\s*nowTick,/.test(screen), 'screen derives freshness from the watermark + tick');
    // PR #39: last-seen copy derives from partnerLastSeenLabel on the
    // screen tick and renders in the partner card subtitle.
    assert.ok(screen.includes('last seen ${'), 'last-seen copy');
    assert.ok(screen.includes('staleLabel: partnerStale ? partnerLastSeenLabel : null'), 'stale label reaches partner card');
    assert.ok(screen.includes('partnerStale={partnerStale}'), 'staleness reaches the map');
    assert.ok(screen.includes("'Last seen'"), 'card stops claiming Live when stale');
    assert.ok(
      partnerUtil.includes('PARTNER_OFFLINE_MS = 120_000'),
      'the 2-minute marker hide threshold is kept'
    );
    assert.ok(
      screen.includes('partnerPuckVisible(true, partnerLastFixAt, nowTick)'),
      'marker hide is tick-evaluated, not memo-dead (PR #33 D3)'
    );

    const map = readSrc('frontend/src/components/DriveMap.tsx');
    assert.ok(map.includes('partnerStale?: boolean'), 'DriveMap accepts partnerStale');
    assert.ok(map.includes('stale={partnerStale}'), 'puck receives the stale flag');
    assert.ok(map.includes('opacity: 0.55'), 'stale puck is dimmed');
    assert.ok(map.includes("'#9CA3AF'"), 'stale ring is muted grey');
  });

  await t.test('B. Connection quality: one derivation, channel + heartbeat inputs, pill copy, hidden when live', () => {
    const ctx = readSrc('frontend/src/context/AppContext.tsx');
    assert.ok(
      ctx.includes("connectionQuality: 'live' | 'weak' | 'offline'"),
      'connectionQuality lives in state'
    );
    assert.ok(ctx.includes('SET_CONNECTION_QUALITY'), 'quality action exists');
    assert.ok(ctx.includes('deriveConnectionQuality'), 'single derivation function exists');
    assert.ok(ctx.includes('channelSubscribedRef'), 'channel status is an input');
    assert.ok(ctx.includes('heartbeatFailuresRef'), 'heartbeat streak is an input');
    assert.ok(
      ctx.includes("channelSubscribedRef.current = status === 'SUBSCRIBED'"),
      'subscribe callback feeds the channel input'
    );
    // Refused, malformed and unreachable all count: T-065 in
    // hardening_phase3_sync runs the loop that reports them here.
    assert.match(ctx, /onFailure: \(\) => \{\s*heartbeatFailuresRef\.current \+= 1;\s*deriveConnectionQuality\(\);/);
    assert.ok(ctx.includes('heartbeatFailuresRef.current = 0'), 'heartbeat success resets the streak');
    assert.ok(
      ctx.includes('!subscribed && failures >= 2'),
      'offline needs a dead socket AND two failed heartbeats'
    );
    assert.ok(ctx.includes("quality = 'offline'"), 'offline is derivable');
    assert.ok(
      ctx.includes('Math.max(lastPartnerFixAtRef.current, lastAnyMemberFixAtRef.current) > 30_000'),
      'no fix from ANY member >30s while subscribed reads as one-way trouble (weak); group-generalised, identical for 2 drivers'
    );

    const screen = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
    assert.ok(
      screen.includes("appState.connectionQuality !== 'live'"),
      'pill renders only when quality is not live'
    );
    assert.ok(
      screen.includes('Connection weak — positions may be delayed'),
      'weak pill copy'
    );
    assert.ok(
      screen.includes("You're offline — still tracking, will resync when you're back"),
      'offline pill copy'
    );
  });

  await t.test('C. GPS weak: >50m sustained ~15s surfaces gpsWeak, chip copy on the drive tab', () => {
    const ctx = readSrc('frontend/src/context/AppContext.tsx');
    assert.ok(ctx.includes('gpsWeak: boolean'), 'gpsWeak lives in state');
    assert.ok(ctx.includes('SET_GPS_WEAK'), 'gpsWeak action exists');
    assert.ok(ctx.includes('GPS_WEAK_ACCURACY_METERS = 50'), 'coarse threshold is 50m');
    assert.ok(ctx.includes('GPS_WEAK_SUSTAIN_MS = 15_000'), 'sustain window is ~15s');
    assert.ok(ctx.includes('gpsWeakSinceRef'), 'coarse streak is tracked from the fix callback');
    assert.ok(
      ctx.includes('acc > GPS_WEAK_ACCURACY_METERS'),
      'accuracy from my own fixes drives the streak'
    );

    const screen = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
    assert.ok(screen.includes('appState.gpsWeak'), 'drive tab reads gpsWeak');
    assert.ok(screen.includes('GPS weak — position approximate'), 'GPS chip copy');
  });

  await t.test('D. session_locations writes: shared writer, exactly one ~3s retry, no loop', () => {
    const svc = readSrc('frontend/src/services/locationService.ts');
    assert.ok(svc.includes('persistSessionLocation'), 'shared durable writer exists');
    assert.ok(svc.includes('upsertSessionLocationOnce'), 'single-attempt helper exists');
    assert.ok(svc.includes('WRITE_RETRY_DELAY_MS = 3000'), 'retry delay is ~3s');
    const attempts = svc.split('upsertSessionLocationOnce(').length - 1;
    assert.equal(
      attempts,
      3,
      'exactly one primary call + one retry call (plus the definition) — no retry loop'
    );
    const writerUses = svc.split('persistSessionLocation(').length - 1;
    assert.ok(writerUses >= 3, 'foreground watcher AND background task use the shared writer');
    const upsertSites = svc.split(".from('session_locations').upsert").length - 1;
    assert.equal(upsertSites, 1, 'the raw upsert exists only inside the shared writer');
    assert.ok(
      svc.includes('return !error'),
      'supabase result error field decides success (it does not throw)'
    );
    assert.ok(svc.includes('Promise.allSettled(writes)'), 'broadcast batching is unchanged');
  });

  await t.test('E. Timeout budgets stay pinned: authFetch 12s, routing 8.5s', () => {
    const supa = readSrc('frontend/src/services/supabaseClient.ts');
    // PR #40: 30s default stacked dead-link promises; budget is 12s.
    assert.ok(supa.includes('callerTimeoutMs ?? REQUEST_TIMEOUT_MS'), 'authFetch uses the shared default timeout');
    const retry = readSrc('frontend/src/services/requestRetry.ts');
    assert.ok(retry.includes('export const REQUEST_TIMEOUT_MS = 12_000'), 'authFetch keeps its 12s default timeout');
    const routing = readSrc('frontend/src/services/routingService.ts');
    assert.ok(routing.includes('const REQUEST_TIMEOUT_MS = 8500'), 'routing keeps its 8.5s timeout');
  });
});
