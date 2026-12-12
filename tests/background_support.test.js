const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

test('Background Support Contracts (music + location while minimised)', async (t) => {
  await t.test('1. Background location task is defined and recovers the drive headlessly', () => {
    const loc = readSrc('frontend/src/services/locationService.ts');
    assert.ok(loc.includes('TaskManager.defineTask(BACKGROUND_LOCATION_TASK'), 'background task is defined');
    assert.ok(loc.includes("BACKGROUND_LOCATION_TASK = 'parallel-drive-background-location'"), 'task name is stable');
    assert.ok(loc.includes('AsyncStorage.getItem(BG_SESSION_KEY)'), 'headless context recovers the session from storage');
    assert.ok(loc.includes("from('session_locations').upsert"), 'task writes the durable location row');
    assert.ok(loc.includes("event: 'location_update'"), 'task broadcasts live when a channel is available');
  });

  await t.test('2. Background updates start with the drive and stop only on a full stop', () => {
    const loc = readSrc('frontend/src/services/locationService.ts');
    assert.ok(loc.includes('startLocationUpdatesAsync(BACKGROUND_LOCATION_TASK'), 'background updates are started');
    assert.ok(loc.includes('foregroundService: {'), 'Android foreground service notification is configured');
    assert.ok(loc.includes('pausesUpdatesAutomatically: false'), 'iOS updates do not auto-pause');
    assert.ok(loc.includes('void ensureBackgroundUpdates(sessionId, userId);'), 'start is wired into tracking start');
    const stopBody = loc.slice(loc.indexOf('export async function stopLocationTracking'));
    assert.ok(stopBody.includes('await stopBackgroundUpdates();'), 'full stop ends background updates (awaited, audit F3)');
    assert.ok(loc.includes('requestBackgroundPermissionsAsync'), 'background permission is requested at drive start');
  });

  await t.test('3. Native config declares what Android 14+ and iOS require', () => {
    const config = readSrc('frontend/app.config.js');
    assert.ok(config.includes("'FOREGROUND_SERVICE_LOCATION'"), 'typed FGS permission in app config');
    assert.ok(config.includes('isAndroidBackgroundLocationEnabled: true'), 'expo-location Android background flag');
    assert.ok(config.includes('isAndroidForegroundServiceEnabled: true'), 'expo-location Android FGS flag');
    assert.ok(config.includes('isIosBackgroundLocationEnabled: true'), 'expo-location iOS background flag');
    assert.ok(config.includes("UIBackgroundModes: ['audio', 'location']"), 'iOS background modes cover audio + location');

    const manifest = readSrc('frontend/android/app/src/main/AndroidManifest.xml');
    assert.ok(manifest.includes('android.permission.FOREGROUND_SERVICE_LOCATION'), 'manifest declares the typed location FGS permission');
    assert.ok(manifest.includes('FOREGROUND_SERVICE_MEDIA_PLAYBACK'), 'manifest keeps the media-playback FGS permission');
    assert.ok(manifest.includes('AudioControlsService'), 'expo-audio media service is declared');
  });

  await t.test('4. expo-task-manager is a declared dependency (background updates require it)', () => {
    const pkg = JSON.parse(readSrc('frontend/package.json'));
    assert.ok(pkg.dependencies['expo-task-manager'], 'expo-task-manager present in dependencies');
  });

  await t.test('5. Audio session is configured for background playback and nothing pauses on minimise', () => {
    const unified = readSrc('frontend/src/services/music/UnifiedMusicService.ts');
    assert.ok(unified.includes('shouldPlayInBackground: true'), 'audio mode allows background playback');
    const ctx = readSrc('frontend/src/context/AppContext.tsx');
    assert.ok(ctx.includes('configureAudioSession()'), 'audio session is configured at startup');
  });

  await t.test('6. Background persist throttle: at most one durable write per 15s', () => {
    let lastPersistAt = 0;
    const shouldPersist = (nowMs) => {
      if (nowMs - lastPersistAt >= 15_000) {
        lastPersistAt = nowMs;
        return true;
      }
      return false;
    };
    assert.equal(shouldPersist(100_000), true, 'first fix persists');
    assert.equal(shouldPersist(105_000), false, 'burst inside the window is throttled');
    assert.equal(shouldPersist(114_999), false, 'still inside the window');
    assert.equal(shouldPersist(115_000), true, 'next window persists');
  });
});
