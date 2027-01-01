// Live two-phone test of 1.0.40 (2027-01-01): what the drivers saw.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadGraph, readSrc } = require('./helpers/harness');

const fresh = (p) => loadGraph(p, { pkgRoot: 'frontend' });
const ctx = readSrc('frontend/src/context/AppContext.tsx');
const screen = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
const handlerOf = (name) => {
  const start = ctx.indexOf(`event: '${name}' }`);
  return ctx.slice(start, ctx.indexOf("channel.on('broadcast'", start));
};

test('a partner stopping navigation is announced once', () => {
  const stopped = handlerOf('navigation_stopped');
  const ended = handlerOf('navigation_ended');
  assert.doesNotMatch(stopped, /notify\(|interruptionEvent\(/, 'the stop signal is silent');
  assert.match(ended, /notify\(/);
  // Offline, only the last of the two signals is delivered.
  for (const h of [stopped, ended]) assert.match(h, /type: 'WITHDRAW_NAV_INVITE'/);
  // After an arrival was announced, closing the screen says nothing more.
  assert.match(screen, /if \(navArrivedRef\.current\) return;\s+if \(channel && othersToTell/);
});

test('the top-left chip opens that driver, not the vibes', () => {
  const at = screen.indexOf('style={[\n                  styles.partnerLiveChip');
  assert.ok(at > 0);
  const chip = screen.slice(at - 300, at + 1200);
  assert.match(chip, /onPress=\{openPartnerFromChip\}/);
  assert.doesNotMatch(chip, /setStatusSheetOpen|vibe/);
  const open = screen.slice(screen.indexOf('const openPartnerFromChip'));
  assert.match(open.slice(0, 400), /setActiveTab\('drive'\)[\s\S]*setPartnerSheetOpen\(true\)/);
});

test('the driver sheet says how they are and how far', () => {
  const { driverStatusLine } = fresh('frontend/src/utils/partnerRoute.ts');
  assert.equal(driverStatusLine('live', null, '1.2 km'), 'Live · 1.2 km away');
  assert.equal(driverStatusLine('stale', 'last seen 40s ago', '1.2 km'), 'Last seen 40s ago · 1.2 km away');
  assert.equal(driverStatusLine('offline', 'last seen 4m ago', '1.2 km'), 'Offline · last seen 4m ago');
  assert.equal(driverStatusLine('none', null, null), 'Waiting for their location');
});

// ── Shared music after a restart ────────────────────────────────
const order = () => fresh('frontend/src/services/music/musicOrder.ts');

/** The server's save rule (save_music_state), in memory. */
function musicServer() {
  let row = null;
  const events = new Map();
  return {
    row: () => row,
    post: async (b) => {
      const body = JSON.stringify([b.songId, b.positionMs, b.isPlaying, b.startAtServerMs ?? null]);
      if (events.has(b.eventId)) {
        return events.get(b.eventId) === body
          ? { status: 200, revision: row.revision }
          : { status: 409, code: 'IDEMPOTENCY_KEY_REUSE' };
      }
      const current = row ? row.revision : 0;
      if (b.expectedRevision !== current) {
        return { status: 409, code: 'REVISION_CONFLICT', currentRevision: current };
      }
      row = { ...b, revision: current + 1 };
      events.set(b.eventId, body);
      return { status: 200, revision: row.revision };
    },
  };
}
const save = (seq, extra = {}) => ({
  eventId: 'music-sel-a', eventSeq: seq, songId: 's1', positionMs: 0, isPlaying: true,
  playbackAuthorityUserId: 'user-one', ...extra,
});

test('the first song, its pause and a new leader are all saved', async () => {
  const { createMusicStateSaver } = order();
  const server = musicServer();
  const saver = createMusicStateSaver({ post: server.post, currentSeq: () => 0 });
  await saver.save('drive', save(1_800_000_000));
  assert.equal(server.row()?.isPlaying, true, 'first save is accepted');
  // A pause carries the id of the song start it belongs to.
  await saver.save('drive', save(1_800_000_001, { isPlaying: false, positionMs: 5000 }));
  assert.equal(server.row().isPlaying, false, 'a restart must not resume a paused song');
  await saver.save('drive', save(1_800_000_001, { isPlaying: false, playbackAuthorityUserId: 'user-two' }));
  assert.equal(server.row().playbackAuthorityUserId, 'user-two');
});

test('two phones save in turn; an overtaken save never wins', async () => {
  const { createMusicStateSaver } = order();
  const server = musicServer();
  let now = 0;
  const a = createMusicStateSaver({ post: server.post, currentSeq: () => now });
  const b = createMusicStateSaver({ post: server.post, currentSeq: () => now });
  await a.save('drive', save(10));
  await b.save('drive', save(11, { songId: 's2' }));
  await a.save('drive', save(12, { songId: 's3' }));
  assert.equal(server.row().songId, 's3');
  now = 13;
  await b.save('drive', save(12, { songId: 'old', eventId: 'music-sel-b' }));
  assert.equal(server.row().songId, 's3');
});

test('a restarted phone is not taken for an old one', () => {
  const { nextMusicSeq } = order();
  const before = nextMusicSeq(1, 1_798_789_000_000);
  const partner = nextMusicSeq(before, 1_798_789_010_000);
  const restarted = nextMusicSeq(1, 1_798_789_060_000);
  assert.ok(restarted > partner, 'its invite, pause and seek are accepted');
  assert.equal(nextMusicSeq(partner, 1_000), partner + 1, 'never goes back');
  for (const file of ['context/AppContext.tsx', 'components/MusicTab.tsx', 'screens/ActiveDriveScreen.tsx']) {
    assert.doesNotMatch(readSrc(`frontend/src/${file}`),
      /(eventSeq|musicEventSeqRef\.current) \|\| 0\) \+ 1/, file);
  }
});

test('a saved song is restored only when it is news', () => {
  const { savedEventId, readSavedMusic } = order();
  const snap = {
    eventId: savedEventId('music-sel-a', 50, 'user-one'), revision: 3, songId: 's1', isPlaying: true,
    positionMs: 1000, serverTimestamp: 100_000, startAtServerMs: 102_000,
    songMetadata: { durationMs: 60_000 },
  };
  const r = readSavedMusic(snap, { currentSeq: 1, serverNowMs: 110_000 });
  assert.equal(r.eventId, 'music-sel-a', 'the id the others still use in their ticks');
  assert.equal(r.seq, 50);
  assert.equal(r.news, true);
  assert.equal(r.playingFromMs, 102_000, 'the song began at the shared start, not at the save');
  assert.equal(readSavedMusic(snap, { currentSeq: 50, serverNowMs: 110_000 }).news, false,
    'a phone that only lost its connection keeps playing untouched');
  assert.equal(readSavedMusic(snap, { currentSeq: 51, serverNowMs: 110_000 }).news, false);
  assert.equal(readSavedMusic(snap, { currentSeq: 1, serverNowMs: 999_000 }).news, false, 'it has ended');
});

test('the save counter never touches the song counter', () => {
  const start = ctx.indexOf('const persistAuthoritativeMusicState');
  const body = ctx.slice(start, ctx.indexOf('const [destModalOpenFn', start));
  assert.doesNotMatch(body, /musicEventSeqRef\.current = |SET_MUSIC_REVISION/);
  assert.match(ctx, /readSavedMusic\(/);
  // A song that began without the partner is saved as well.
  assert.match(ctx, /soloSaveTimer/);
});

// ── Live / last seen ────────────────────────────────────────────
test('a parked driver stays live between its slow updates', () => {
  const { partnerFreshness } = fresh('frontend/src/utils/partnerRoute.ts');
  const { participantFreshness } = fresh('frontend/src/utils/participants.ts');
  // Parked phones send every 15 s at best; 28 s was seen live.
  assert.equal(partnerFreshness(0, 28_000, 0), 'live');
  assert.equal(participantFreshness({ lastFixAt: 0, speedMps: 0.3 }, 28_000), 'live');
  assert.equal(partnerFreshness(0, 40_000, 0), 'stale', 'but silence still shows');
  // Moving or unknown: 15 s, as before.
  for (const speed of [20, null, undefined]) {
    assert.equal(partnerFreshness(0, 16_000, speed), 'stale');
    assert.equal(participantFreshness({ lastFixAt: 0, speedMps: speed }, 16_000), 'stale');
  }
});

// ── Honest labels ───────────────────────────────────────────────
test('the music badge never claims a sync that is not there', () => {
  const { musicSyncLabel } = fresh('frontend/src/services/music/musicListUx.ts');
  assert.equal(musicSyncLabel(['Asha'], 'synced', true), 'Offline — playing on this phone');
  const tab = readSrc('frontend/src/components/MusicTab.tsx');
  const solo = tab.slice(tab.indexOf('const startSoloFromInvite ='), tab.indexOf('startSoloFromInviteRef.current ='));
  assert.doesNotMatch(solo, /'SET_SYNC_STATUS', payload: 'synced'/, 'nobody has answered yet');
  assert.match(solo, /unansweredRef\.current = true/);
  // Seen on the emulator: the player's own progress updates said "synced".
  assert.match(tab, /if \(status\.playing === true && !unansweredRef\.current\) \{\s+dispatch\(\{ type: 'SET_SYNC_STATUS', payload: 'synced' \}\)/);
  const late = ctx.slice(ctx.indexOf('const sendTargetedCatchUp'));
  assert.match(late.slice(0, 2500), /'SET_SYNC_STATUS', payload: 'synced'/, 'somebody has now');
});

test('a banner never covers the next turn', () => {
  const { setBannerTop, getBannerTop } = fresh('frontend/src/utils/bannerTop.ts');
  assert.equal(getBannerTop(), 0);
  setBannerTop(180);
  assert.equal(getBannerTop(), 180);
  assert.match(readSrc('frontend/src/components/NotificationHost.tsx'), /Math\.max\(bannerTop, insets\.top \+ 6/);
  assert.match(screen, /onLayout=\{[^}]*setBannerTop\(/);
});

test('switched-off location is said on the drive screen', () => {
  assert.match(screen, /hasServicesEnabledAsync\(\)/);
  assert.match(screen, /Location is off/);
});

// ── Timers while minimised ──────────────────────────────────────
test('timers stay awake only while minimised music needs them', () => {
  const { needsBackgroundTimers, PAUSED_HOLD_MS } = loadGraph('frontend/src/services/backgroundTimers.ts', {
    pkgRoot: 'frontend', stubs: { 'react-native': { Platform: { OS: 'ios' }, NativeModules: {} } },
  });
  const base = { inDrive: true, hasSong: true, playing: true, waiting: false, pausedForMs: 0 };
  assert.equal(needsBackgroundTimers(base), true);
  assert.equal(needsBackgroundTimers({ ...base, playing: false }), true, 'Play in the notification');
  assert.equal(needsBackgroundTimers({ ...base, playing: false, pausedForMs: PAUSED_HOLD_MS }), false);
  assert.equal(needsBackgroundTimers({ ...base, hasSong: false, playing: false, waiting: true }), true);
  assert.equal(needsBackgroundTimers({ ...base, hasSong: false, playing: false }), false);
  assert.equal(needsBackgroundTimers({ ...base, inDrive: false }), false, 'never outside a drive');
});

test('holding is started once and always let go', async () => {
  let run;
  let starts = 0;
  const bt = loadGraph('frontend/src/services/backgroundTimers.ts', {
    pkgRoot: 'frontend',
    stubs: {
      'react-native': {
        Platform: { OS: 'android' },
        AppRegistry: { registerHeadlessTask: (_k, provider) => { run = provider(); } },
        NativeModules: { TimerKeepAliveModule: { start: () => { starts += 1; finished = false; run({}).then(() => { finished = true; }); } } },
      },
    },
  });
  let finished = true;
  bt.holdBackgroundTimers(true);
  bt.holdBackgroundTimers(true);
  assert.equal(starts, 1);
  assert.equal(finished, false);
  bt.holdBackgroundTimers(false);
  await new Promise((r) => setImmediate(r));
  assert.equal(finished, true);
  bt.holdBackgroundTimers(true);
  assert.equal(starts, 2);
});

// ── Drive notification ──────────────────────────────────────────
test('a button label left behind by the system is put right, once', async () => {
  const sent = [];
  let onScreen = null;
  let dropNext = false;
  const svc = loadGraph('frontend/src/services/driveNotificationService.ts', {
    pkgRoot: 'frontend',
    stubs: {
      'react-native': { Platform: { OS: 'android' } },
      'frontend/src/services/notificationSettingsService': {},
      'expo-notifications': {
        AndroidImportance: {}, AndroidNotificationVisibility: {}, setNotificationHandler() {},
        setNotificationChannelAsync: async () => {},
        setNotificationCategoryAsync: async () => {},
        getPermissionsAsync: async () => ({ granted: true }),
        scheduleNotificationAsync: async (r) => {
          sent.push(r.content.categoryIdentifier);
          if (dropNext) dropNext = false;
          else onScreen = { request: { identifier: r.identifier, content: r.content } };
        },
        getPresentedNotificationsAsync: async () => (onScreen ? [onScreen] : []),
      },
    },
  });
  const song = { songTitle: 'A', songArtist: 'B' };
  await svc.showOrUpdateDriveNotification({ ...song, isPlaying: false });
  dropNext = true;
  await svc.showOrUpdateDriveNotification({ ...song, isPlaying: true });
  assert.equal(onScreen.request.content.categoryIdentifier, svc.DRIVE_MUSIC_PAUSED_CATEGORY_ID);
  await new Promise((r) => setTimeout(r, svc.CONFIRM_SHOWN_MS + 200));
  assert.equal(onScreen.request.content.categoryIdentifier, svc.DRIVE_MUSIC_CATEGORY_ID);
  await new Promise((r) => setTimeout(r, svc.CONFIRM_SHOWN_MS + 200));
  assert.equal(sent.length, 3, 'right now: nothing more is posted');
});
