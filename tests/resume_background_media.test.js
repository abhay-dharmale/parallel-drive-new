const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

test('Resume Restore + Background Media Contracts (PR #20)', async (t) => {
  await t.test('1. Restore gate: navigator holds first paint only while a live recovery target exists', () => {
    const nav = readSrc('frontend/src/navigation/RootNavigator.tsx');
    assert.ok(nav.includes('recoveryTargetLive'), 'navigator reads the recovery-target flag');
    assert.ok(nav.includes('sessionRecoveryReady'), 'gate releases when recovery settles');
    assert.ok(
      nav.includes('restoreGateActive = authReady && recoveryTargetLive && !sessionRecoveryReady'),
      'gate engages only in the unsettled-recovery window'
    );
    assert.ok(nav.includes('Reconnecting to your drive…'), 'gate shows the branded reconnecting screen');
    assert.ok(nav.includes('restoreGateExpired'), 'gate has an expiry state');
    assert.ok(nav.includes('setTimeout(() => setRestoreGateExpired(true), 6000)'), 'safety valve is 6 seconds');
    // The gate renders INSTEAD of the navigator, never after it.
    assert.ok(
      nav.indexOf('Reconnecting to your drive…') < nav.indexOf('<NavigationContainer'),
      'gate pre-empts the navigator mount'
    );
    // Users with no stored session keep the auth-only first paint.
    assert.ok(nav.includes('if (!authReady)'), 'auth gate still comes first');
  });

  await t.test('2. AppContext: recovery-target flag is set after the user-match check, before the backend fetch', () => {
    const ctx = readSrc('frontend/src/context/AppContext.tsx');
    assert.ok(ctx.includes('recoveryTargetLive: boolean'), 'state carries the flag');
    assert.ok(ctx.includes("| { type: 'SESSION_RECOVERY_TARGET_LIVE' }"), 'action type exists');
    assert.ok(ctx.includes("case 'SESSION_RECOVERY_TARGET_LIVE':"), 'reducer handles the action');

    const dispatchIdx = ctx.indexOf("dispatch({ type: 'SESSION_RECOVERY_TARGET_LIVE' })");
    const fetchIdx = ctx.indexOf('authFetch(`/api/sessions/${stored.sessionId}`)');
    assert.ok(dispatchIdx !== -1 && fetchIdx !== -1, 'both the dispatch and the recovery fetch exist');
    assert.ok(dispatchIdx < fetchIdx, 'flag is dispatched BEFORE the backend round-trip');

    // The flag is cleared when recovery completes and on session clear,
    // so it can never leak across drives or cold starts.
    const clears = ctx.split('recoveryTargetLive: false').length - 1;
    assert.ok(clears >= 3, 'flag cleared in initial state, SESSION_RECOVERY_COMPLETE and CLEAR_SESSION');
  });

  await t.test('3. Battery exemption: once per install, Android only, flag written before the intent', () => {
    const svc = readSrc('frontend/src/services/batteryExemption.ts');
    assert.ok(svc.includes('pd.batteryExemptionAsked.v1'), 'once-per-install flag key');
    assert.ok(svc.includes("Platform.OS !== 'android'"), 'Android-only');
    assert.ok(
      svc.includes('android.settings.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS'),
      'fires the system exemption intent'
    );
    assert.ok(svc.includes('Linking.sendIntent'), 'uses RN core sendIntent');
    assert.ok(svc.includes('Constants.expoConfig?.android?.package'), 'package name from expo-constants');
    assert.ok(svc.includes('package:${packageName}'), 'intent data targets our package');
    assert.ok(
      svc.indexOf('setItem(BATTERY_EXEMPTION_ASKED_KEY') < svc.indexOf('sendIntent'),
      'flag is set BEFORE firing, so a failed intent never nags twice'
    );

    const ctx = readSrc('frontend/src/context/AppContext.tsx');
    assert.ok(ctx.includes('maybeRequestBatteryExemption()'), 'asked from the drive-start path in AppContext');
    assert.ok(ctx.includes('void maybeRequestBatteryExemption()'), 'fire-and-forget: never blocks drive start');
  });

  await t.test('4. App config: battery permission + notifications plugin + dependency', () => {
    const config = readSrc('frontend/app.config.js');
    assert.ok(config.includes("'REQUEST_IGNORE_BATTERY_OPTIMIZATIONS'"), 'battery permission declared');
    assert.ok(config.includes("'expo-notifications'"), 'expo-notifications plugin registered');
    assert.ok(config.includes("'FOREGROUND_SERVICE_LOCATION'"), 'existing permissions kept');

    const manifest = readSrc('frontend/android/app/src/main/AndroidManifest.xml');
    assert.ok(
      manifest.includes('android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS'),
      'committed manifest carries the battery permission'
    );
    assert.ok(
      manifest.includes('android.permission.POST_NOTIFICATIONS'),
      'committed manifest carries the notification permission'
    );

    const pkg = readSrc('frontend/package.json');
    assert.ok(pkg.includes('"expo-notifications"'), 'expo-notifications is a dependency');
    assert.ok(pkg.includes('"expo-constants"'), 'expo-constants is a direct dependency');
  });

  await t.test('5. Drive notification service: one sticky surface, category transport actions, registration pattern', () => {
    const svc = readSrc('frontend/src/services/driveNotificationService.ts');
    assert.ok(svc.includes("DRIVE_NOTIFICATION_ID = 'pd-drive-session'"), 'fixed notification identifier');
    assert.ok(svc.includes('sticky: true'), 'notification is sticky on Android');
    assert.ok(svc.includes("DRIVE_MUSIC_CATEGORY_ID = 'drive-music'"), 'media category id');
    assert.ok(svc.includes("'drive-music'"), 'category id literal present');
    assert.ok(svc.includes("DRIVE_ACTION_PREVIOUS = 'pd-prev'"), 'previous action id');
    assert.ok(svc.includes("DRIVE_ACTION_TOGGLE = 'pd-toggle'"), 'toggle action id');
    assert.ok(svc.includes("DRIVE_ACTION_NEXT = 'pd-next'"), 'next action id');
    assert.ok(svc.includes('opensAppToForeground: false'), 'actions never force the app open');
    assert.ok(svc.includes('setNotificationCategoryAsync'), 'category is registered');
    assert.ok(svc.includes('registerDriveTransportHandlers'), 'transport handler registration export');
    assert.ok(
      svc.includes('addNotificationResponseReceivedListener'),
      'single response listener routes the actions'
    );
    assert.ok(svc.includes('transportHandlers?.togglePlayPause()'), 'toggle routes to the registered handler');
    assert.ok(svc.includes('transportHandlers?.next()'), 'next routes to the registered handler');
    assert.ok(svc.includes('transportHandlers?.previous()'), 'previous routes to the registered handler');
    // A control surface, not an alert.
    assert.ok(svc.includes('shouldShowBanner: false'), 'no banner');
    assert.ok(svc.includes('shouldPlaySound: false'), 'no sound');
    assert.ok(svc.includes('shouldSetBadge: false'), 'no badge');
    assert.ok(svc.includes('Parallel Drive · Drive running'), 'session title');
    assert.ok(svc.includes('Session in progress'), 'no-song body fallback');
    assert.ok(svc.includes('dismissNotificationAsync'), 'dismiss path exists');
  });

  await t.test('6. AppContext wiring: setup + listener, show on drive start, update on music change, dismiss on end', () => {
    const ctx = readSrc('frontend/src/context/AppContext.tsx');
    assert.ok(ctx.includes('ensureDriveNotificationSetup()'), 'setup runs from the provider');
    assert.ok(ctx.includes('registerDriveNotificationResponseListener()'), 'response listener registered once');
    assert.ok(ctx.includes('requestDriveNotificationPermission()'), 'permission asked at drive start');
    assert.ok(ctx.includes('showOrUpdateDriveNotification({'), 'notification shown/updated from the provider');
    assert.ok(ctx.includes('dismissDriveNotification()'), 'notification dismissed when the session ends');
    assert.ok(
      ctx.includes("session.status === 'waiting' || session.status === 'active'"),
      'surface is scoped to waiting/active drives'
    );
  });

  await t.test('7. MusicTab: notification actions run the same handlers as the on-screen transport', () => {
    const tab = readSrc('frontend/src/components/MusicTab.tsx');
    assert.ok(tab.includes('registerDriveTransportHandlers({'), 'handlers registered on mount');
    assert.ok(tab.includes('registerDriveTransportHandlers(null)'), 'handlers cleared on unmount');
    assert.ok(tab.includes('void handlePlayPause()'), 'toggle reuses the player toggle handler');
    assert.ok(tab.includes('next: () => handleSkipTrack(1)'), 'next reuses the skip handler');
    assert.ok(tab.includes('previous: () => handleSkipTrack(-1)'), 'previous reuses the skip handler');
  });

  await t.test('8. YouTube wrapper: media session is guarded, metadata from the cued track, play/pause via the bridge path', () => {
    const host = readSrc('frontend/src/components/YouTubePlayerHost.tsx');
    assert.ok(host.includes('MEDIA_SESSION_SCRIPT'), 'media session script exists');
    assert.ok(host.includes("'mediaSession' in navigator"), 'feature check guards the whole script');
    assert.ok(host.includes('__pdMediaSessionInstalled'), 'script installs at most once');
    assert.ok(host.includes('navigator.mediaSession.metadata'), 'metadata is published');
    assert.ok(host.includes('new MediaMetadata({'), 'metadata uses the MediaMetadata constructor');
    assert.ok(host.includes('getVideoData'), 'metadata comes from the cued track in the player');
    assert.ok(host.includes("setActionHandler('play'"), 'play action handler registered');
    assert.ok(host.includes("setActionHandler('pause'"), 'pause action handler registered');
    assert.ok(host.includes("sendPlayerCommand('playVideo')"), 'play forwards through the player bridge command');
    assert.ok(host.includes("sendPlayerCommand('pauseVideo')"), 'pause forwards through the player bridge command');
    // The script is actually injected, on top of (never instead of)
    // the Android message bridge.
    assert.ok(
      host.includes('MESSAGE_BRIDGE_SCRIPT + MEDIA_SESSION_SCRIPT'),
      'Android injection keeps the message bridge and adds the media session'
    );
    assert.ok(host.includes('injectedJavaScriptBeforeContentLoaded'), 'injected before content loads');
  });
});
