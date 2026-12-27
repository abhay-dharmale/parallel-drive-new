const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8').replace(/\r\n/g, '\n');

test('Post-end location writes (audit F3) contracts', async (t) => {
  const loc = readSrc('frontend/src/services/locationService.ts');

  await t.test('1. Background task verifies the session is live before sharing', () => {
    assert.ok(loc.includes('verifySessionStillShareable'), 'fail-closed session check exists');
    const taskBody = loc.slice(loc.indexOf('TaskManager.defineTask'));
    const verifyAt = taskBody.indexOf('await verifySessionStillShareable(sessionId, userId)');
    const broadcastAt = taskBody.indexOf("event: 'location_update'");
    const persistAt = taskBody.indexOf('persistSessionLocation(sessionId, userId');
    assert.ok(verifyAt >= 0, 'task awaits the session check');
    assert.ok(verifyAt < broadcastAt, 'check runs before any broadcast');
    assert.ok(verifyAt < persistAt, 'check runs before any durable write');
  });

  await t.test('2. Verification fails closed and self-heals on a dead session', () => {
    const fn = loc.slice(
      loc.indexOf('async function verifySessionStillShareable'),
      loc.indexOf('try {\n  TaskManager.defineTask')
    );
    assert.ok(fn.includes('if (error) return false'), 'query error = no share (transient)');
    assert.ok(fn.includes('noteMissingSessionRead(sessionId)'), 'missing row counted toward R2-4 self-heal');
    assert.ok(fn.includes('await selfHealDeadSession(sessionId, userId)'), 'confirmed-dead self-heals');
    assert.ok(fn.includes("data.status === 'waiting'"), 'waiting inside join window may share');
    assert.ok(fn.includes('WAITING_WINDOW_MS'), 'waiting window is bounded');
    assert.ok(fn.includes("data.status === 'active'"), 'active may share');
    assert.ok(fn.includes('lease_expires_at') && fn.includes('max_expires_at') && fn.includes('scheduled_end_at'),
      'all expiry timestamps are honoured');
    assert.ok(fn.includes('data.creator_id === userId || data.partner_id === userId'),
      'membership is required');
    assert.ok(loc.includes('await stopBackgroundUpdates()'), 'self-heal stops background updates');
    assert.ok(fn.includes('catch {\n    return false;'), 'unexpected failure fails closed');
  });

  await t.test('3. Full stop is awaited; internal restart never stops background updates', () => {
    assert.ok(loc.includes('export async function stopLocationTracking'),
      'stopLocationTracking is async');
    const stopBody = loc.slice(loc.indexOf('export async function stopLocationTracking'));
    assert.ok(stopBody.includes('await stopBackgroundUpdates();'), 'full stop awaits background stop');
    assert.ok(!stopBody.includes('void stopBackgroundUpdates();'), 'no unawaited background stop remains');
    // Internal restart (nav cadence / sharing upgrade) removes the
    // foreground subscription synchronously and bumps the watcher
    // generation; it never routes through the full stop, so a
    // sharing restart cannot kill background updates.
    assert.ok(loc.includes('generation = ++watcherGeneration'), 'internal restart path preserved');
    assert.ok(!loc.includes('stopLocationTracking(false)'), 'restart does not use full stop');
  });

  await t.test('4. Every drive-end path awaits the stop; unmount stops tracking', () => {
    const ctx = readSrc('frontend/src/context/AppContext.tsx');
    // One shared teardown for every way the server or partner ends it.
    assert.match(ctx, /const closeEndedDrive = async \(\) => \{\s*await locationService\.stopLocationTracking\(\);/);
    assert.equal((ctx.match(/await closeEndedDrive\(\);/g) || []).length, 4);
    assert.ok(ctx.includes('onGone: closeEndedDrive'));
    // Every other stop is awaited too, except unmount and the reactive
    // clear, which run where nothing can wait for them.
    const stops = ctx.match(/^.*locationService\.stopLocationTracking\(\).*$/gm) || [];
    const loose = stops.filter((l) => !/await |stopSharing: \(\) =>/.test(l));
    assert.deepEqual(loose.map((l) => l.trim()), Array(2).fill('void locationService.stopLocationTracking();'));
    assert.ok(ctx.includes('void locationService.stopLocationTracking();'),
      'provider unmount / reactive clear stops tracking');
    const ads = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
    // PR #45: sequential await inside the background chain — stop
    // fully completes BEFORE the persisted session is cleared (F3),
    // stronger than the old parallel allSettled.
    assert.ok(
      /await locationService\.stopLocationTracking\(\)\.catch\(\(\) => \{\}\);\s*(\/\/[^\n]*\s*)*await clearActiveSession\(endingSessionId\)\.catch\(\(\) => \{\}\);/.test(ads.replace(/\r\n/g, '\n')),
      'manual end-drive awaits stop before clearing session (F3 order)'
    );
    const nav = readSrc('frontend/src/navigation/RootNavigator.tsx');
    assert.ok(nav.includes('await locationService.stopLocationTracking();'),
      'recovery-error leave-drive awaits stop');
  });

  await t.test('5. PR #21 reactive tracking lifecycle is preserved', () => {
    const ctx = readSrc('frontend/src/context/AppContext.tsx');
    assert.ok(ctx.includes('Reactive location-tracking lifecycle'), 'reactive lifecycle comment intact');
    assert.ok(ctx.includes('trackingSessionRef.current !== session.id'), 'state-driven start intact');
    assert.ok(ctx.includes('pollPartnerId'), 'heartbeat partner-location poll intact');
  });

  await t.test('6. Migration gates location writes/reads on live membership', () => {
    const sql = readSrc('supabase/migrations/20261212_location_write_policies.sql');
    assert.ok(sql.includes('is_live_session_member'), 'live-membership predicate exists');
    assert.ok(sql.includes('security definer'), 'predicate avoids RLS recursion');
    assert.ok(sql.includes('p_user_id = auth.uid()'), 'predicate only answers for the caller');
    assert.ok(sql.includes('locations_insert_live_member'), 'insert policy requires live membership');
    assert.ok(sql.includes('locations_update_live_member'), 'update policy requires live membership');
    assert.ok(sql.includes('locations_select_live_participant'), 'select policy requires live membership');
    assert.ok(sql.includes('sessions_select_live_participant'), 'sessions select requires live status');
    assert.ok(sql.includes('latitude between -90 and 90'), 'latitude range checked');
    assert.ok(sql.includes('longitude between -180 and 180'), 'longitude range checked');
    assert.ok(sql.includes("updated_at > now() - interval '10 minutes'"), 'updated_at lower bound');
    assert.ok(sql.includes("updated_at < now() + interval '5 minutes'"), 'updated_at upper bound');
    assert.ok(sql.includes('on realtime.messages'), 'realtime channel access ends with the session');
    assert.ok((sql.match(/drop policy if exists/g) || []).length >= 8, 'migration is idempotent');
  });
});
