const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

test('Core Stability & Edge-Case Fixes (v1.0.21)', async (t) => {
  await t.test('1. Spotify tokens validate owning clientId before reuse', () => {
    const src = readSrc('frontend/src/services/music/spotifyAuthService.ts');
    assert.ok(src.includes('clientId?: string;'), 'SpotifyTokens carries clientId');
    assert.ok(
      src.includes('parsed.clientId !== SPOTIFY_CLIENT_ID'),
      'Mismatched or legacy tokens from old client ID are cleared'
    );
    assert.ok(
      src.includes('clientId: SPOTIFY_CLIENT_ID'),
      'Saved tokens stamp current SPOTIFY_CLIENT_ID'
    );

    const tab = readSrc('frontend/src/components/MusicTab.tsx');
    assert.ok(
      tab.includes('connectingSpotifyRef.current'),
      'Double-tap connect attempts are guarded'
    );
    assert.ok(
      tab.includes('[notify, selectedSource, query]'),
      'handleConnectSpotify includes selectedSource and query dependencies'
    );
  });

  await t.test('2. Background location FGS start guards against concurrent stop/session switch', () => {
    const loc = readSrc('frontend/src/services/locationService.ts');
    assert.ok(loc.includes('let bgTrackingGen = 0;'), 'Generation counter exists');
    assert.ok(loc.includes('bgTrackingGen !== gen'), 'Async permission/start steps verify generation');
    assert.ok(loc.includes('lastBackgroundPersistAt = 0;'), 'Full stop resets background persist throttle');

    // Simulate race where stop runs while background permission dialog is open
    let active = true;
    let gen = 1;
    let startedNative = false;
    const ensure = async (myGen) => {
      await Promise.resolve(); // yields for permission dialog
      if (!active || gen !== myGen) return 'aborted_before_start';
      startedNative = true;
      return 'started';
    };
    const p = ensure(1);
    active = false;
    gen++;
    return p.then((res) => {
      assert.equal(res, 'aborted_before_start');
      assert.equal(startedNative, false, 'Must not start FGS after stopLocationTracking');
    });
  });

  await t.test('3. YouTube host auto-mounts on Drive tab when YouTube track becomes current', () => {
    const drive = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
    assert.ok(drive.includes('isYouTubeSongActive'), 'Detects incoming YouTube song on Drive tab');
    assert.ok(
      drive.includes('if (activeTab === \'music\' || isYouTubeSongActive || hasActiveSong)'),
      'Auto-mounts MusicTab/YouTubePlayerHost when any track becomes active'
    );
  });

  await t.test('4. ActiveDrive resets stack, handles hardware Back, and exits cleanly when session clears', () => {
    const rootNav = readSrc('frontend/src/navigation/RootNavigator.tsx');
    const dest = readSrc('frontend/src/screens/DestinationScreen.tsx');
    const join = readSrc('frontend/src/screens/JoinScreen.tsx');
    const drive = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
    const ctx = readSrc('frontend/src/context/AppContext.tsx');

    assert.ok(rootNav.includes('gestureEnabled: false'), 'Swipe back disabled on ActiveDrive');
    assert.ok(dest.includes("routes: [{ name: 'ActiveDrive' }]"), 'Destination resets stack to ActiveDrive');
    assert.ok(join.includes("routes: [{ name: 'ActiveDrive' }]"), 'Join resets stack to ActiveDrive');
    assert.ok(drive.includes("BackHandler.addEventListener('hardwareBackPress'"), 'ActiveDrive intercepts Android hardware Back');
    assert.ok(drive.includes('hadSessionRef'), 'Remote session end resets partner back to Home');
    // PR #45: end-drive is instant — cleanup runs in a background
    // chain (F3-ordered), navigation never waits on it or network.
    assert.ok(
      drive.includes('await clearActiveSession(endingSessionId).catch') &&
        drive.includes('audioService.unloadAudio()'),
      'End Drive cleans storage/audio in background chain'
    );
    assert.ok(
      !drive.includes('await broadcastSessionDecisionAcked'),
      'End Drive navigation does not wait on partner ack'
    );

    // Anchor inside the heartbeat monitor: the R2-8 end_now
    // confirmation also checks 404/410 earlier in the file.
    // The loop calls onGone on 404/410 (T-065, hardening_phase3_sync).
    assert.ok(ctx.includes('onGone: closeEndedDrive'));
    const hb404At = ctx.indexOf('const closeEndedDrive', ctx.indexOf('Heartbeat and Lifecycle Monitor'));
    assert.notEqual(hb404At, -1);
    const hb404Slice = ctx.slice(hb404At, hb404At + 380);
    assert.ok(hb404Slice.includes('stopLocationTracking()'), 'Heartbeat 404/410 stops location tracking');
    assert.ok(hb404Slice.includes('unloadAudio()'), 'Heartbeat 404/410 unloads audio');
  });

  await t.test('5. YouTubeProvider.unload resets state & cold WebView watchdog uses 22s', () => {
    const yt = readSrc('frontend/src/services/music/YouTubeProvider.ts');
    const unloadBody = yt.slice(yt.indexOf('async unload()'), yt.indexOf('isPlayerActive()'));
    assert.ok(unloadBody.includes('this.lastPositionMs = 0'), 'unload resets lastPositionMs');
    assert.ok(unloadBody.includes('this.lastPositionReadAtMs = 0'), 'unload resets lastPositionReadAtMs');
    assert.ok(unloadBody.includes("this.lastKnownPlayerState = 'unstarted'"), 'unload resets lastKnownPlayerState');
    assert.ok(unloadBody.includes('this.stateWaiters = []'), 'unload settles and clears pending waiters');

    const host = readSrc('frontend/src/components/YouTubePlayerHost.tsx');
    // PR #36: budgets live in youtubeTimeouts (single source of
    // truth); the host consumes ytReadyWindowMs, cold window = 22s.
    assert.ok(host.includes('ytReadyWindowMs(hasEverBeenReadyRef.current)'), 'watchdog uses shared ready window');
    const timeouts = readSrc('frontend/src/services/music/youtubeTimeouts.ts');
    assert.ok(timeouts.includes('YT_COLD_READY_WINDOW_MS = 22000'), 'Cold WebView ready watchdog allows 22s');
  });

  await t.test('6. PR #19/#20 hardening: silent Android channel, stale banner cleanup, partner route error, emptyNote reset', () => {
    const notif = readSrc('frontend/src/services/driveNotificationService.ts');
    assert.ok(notif.includes("DRIVE_NOTIFICATION_CHANNEL_ID = 'drive-session'"), 'Uses dedicated silent Android channel');
    assert.ok(notif.includes('setNotificationChannelAsync'), 'Configures silent Android notification channel');
    assert.ok(notif.includes('channelId: DRIVE_NOTIFICATION_CHANNEL_ID'), 'Schedules notification onto silent channel');

    const ctx = readSrc('frontend/src/context/AppContext.tsx');
    assert.ok(ctx.includes('staleNotificationDismissedRef'), 'Dismisses leftover sticky drive notification on clean startup');

    const drive = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
    assert.ok(drive.includes('hasActiveSong'), 'Mounts MusicTab/notification controls for any active track');
    // PR #33: error state lives in the shared usePartnerRoute hook;
    // the chip renders it with tap-to-retry.
    const hook = readSrc('frontend/src/hooks/usePartnerRoute.ts');
    assert.ok(hook.includes("status = 'error'"), 'Partner route handles fetch failure without spinning forever');
    assert.ok(drive.includes('theirs.retry'), 'chip offers retry');

    const tab = readSrc('frontend/src/components/MusicTab.tsx');
    const disconn = tab.slice(tab.indexOf('handleDisconnectSpotify'), tab.indexOf('handleSelectSourceTab'));
    assert.ok(disconn.includes('setEmptyNote(null)'), 'Disconnect Spotify clears emptyNote');
  });
});
