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
  assert.match(screen, /!navArrivedRef\.current && channel && othersToTell/);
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
