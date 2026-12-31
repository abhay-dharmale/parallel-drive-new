// Music start, resume, drift and player handling (2026-12-31).
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadGraph, loadTsModule, readSrc, tick } = require('./helpers/harness');

console.warn = () => {};
const sync = loadTsModule('frontend/src/services/music/syncTiming.ts');
const group = loadTsModule('frontend/src/services/music/groupSync.ts');

// ── Music timing ────────────────────────────────────────────────

/** Seconds until two native players are within `target` ms. */
function converge(startMs, target) {
  let drift = startMs;
  let nudging = false;
  for (let s = 0; s < 120; s++) {
    if (Math.abs(drift) <= target) return s;
    const a = sync.driftCorrection({ source: 'audius', signedDriftMs: drift, nudging, settling: s < 12 });
    if (a.kind === 'seek') return s + 1;
    nudging = a.kind === 'nudge';
    if (nudging) drift -= (a.rate - 1) * 1000;
  }
  return Infinity;
}

test('native players close a small gap quickly and completely', () => {
  assert.ok(converge(110, 40) <= 10, `110 ms: ${converge(110, 40)} s`);
  assert.ok(converge(300, 40) <= 20, `300 ms: ${converge(300, 40)} s`);
  assert.equal(sync.driftCorrection({ source: 'audius', signedDriftMs: 40 }).kind, 'none', 'no chasing of noise');
  assert.ok(sync.driftCorrection({ source: 'audius', signedDriftMs: 5000 * 0.17 }).rate <= 1.02);
});

test('resume waits only as long as the players need', () => {
  assert.ok(sync.resumeMarginMs(true, 120, 20) <= 600);
  assert.ok(sync.resumeMarginMs(true, 120, 20) >= 500);
  assert.equal(sync.resumeMarginMs(true, 2000, 5000), 900);
  assert.equal(sync.resumeMarginMs(false, 50, 0), 900);
});

test('an offline driver does not hold up everybody\'s music', () => {
  const now = 1_000_000;
  const roster = [
    { userId: 'me', lastFixAt: now }, { userId: 'near', lastFixAt: now - 5_000 },
    { userId: 'gone', lastFixAt: now - 300_000 }, { userId: 'new', lastFixAt: null },
  ];
  assert.deepEqual(group.presentReceiverIds(roster, 'me', now), ['near', 'new']);
  assert.ok(group.GROUP_START_TIMEOUT_MS <= 4_000);
});

test('a stalled phone is silent, then rejoins; it never drags the group back', () => {
  const g = new sync.AuthorityStallGuard();
  const read = (running, positionMs, nowMs, key = 'k') => g.read({ running, positionMs, nowMs, key });
  assert.equal(read(false, 0, 0).kind, 'hold', 'still starting');
  assert.equal(read(true, 1000, 1000).kind, 'send');
  assert.equal(read(false, 1500, 2000).kind, 'hold');
  assert.equal(read(false, 1500, 4000).kind, 'hold');
  assert.deepEqual(read(true, 1600, 5000), { kind: 'catch-up', positionMs: 5000 });
  assert.equal(read(true, 6000, 6000).kind, 'send');
  // A seek in between is the driver's own wish: never undone.
  read(false, 6000, 7000);
  assert.equal(read(true, 90_000, 8000, 'after-seek').kind, 'send');
});

// ── Player ──────────────────────────────────────────────────────

function audius() {
  const log = [];
  const player = {
    isLoaded: true, duration: 180, currentTime: 0, playing: false, isBuffering: false, volume: 1,
    addListener: () => ({ remove() {} }),
    play() { log.push('play'); this.playing = this.currentTime < this.duration; },
    pause() { this.playing = false; },
    async seekTo(s) { log.push(`seek ${s}`); this.currentTime = s; },
    setPlaybackRate() {}, replace() {}, remove() {},
  };
  const { AudiusProvider } = loadGraph('frontend/src/services/music/AudiusProvider.ts', {
    pkgRoot: 'frontend',
    stubs: {
      'expo-audio': { createAudioPlayer: () => player, setAudioModeAsync: async () => {} },
      '@react-native-community/netinfo': { __esModule: true, default: { fetch: async () => ({}) } },
    },
  });
  return { provider: new AudiusProvider(), player, log };
}
const SONG = { id: 'abc12', source: 'audius', title: 'T', artist: 'A', thumbnail: '', duration: 180 };

test('a start a few ms late plays at once instead of re-buffering', async () => {
  const { provider, log } = audius();
  assert.ok(await provider.prepare(SONG));
  assert.ok(await provider.playPrepared(SONG.id, 7));
  assert.deepEqual(log, ['play']);
  await provider.pause();
  assert.ok(await provider.playPrepared(SONG.id, 60_000));
  assert.deepEqual(log, ['play', 'seek 60', 'play']);
});

test('a finished song can be played again', async () => {
  for (const again of [(p) => p.resume(), (p) => p.play(SONG, 0)]) {
    const { provider, player } = audius();
    await provider.prepare(SONG);
    player.currentTime = 180;
    assert.ok(await again(provider));
    assert.equal(player.playing, true);
    assert.equal(player.currentTime, 0);
  }
});

test('music is lowered for a spoken turn and always comes back', async () => {
  const { provider, player } = audius();
  await provider.prepare(SONG);
  const spoken = [];
  let stopped = 0;
  const speech = loadTsModule('frontend/src/services/navSpeech.ts', {
    'expo-speech': { speak: (text, o) => spoken.push({ text, o }), stop: async () => { stopped += 1; } },
    './audioPlayerService': { setDucked: (on) => provider.setDucked(on) },
    '@react-native-async-storage/async-storage': { __esModule: true, default: {} },
  });
  speech.speakGuidance('Turn left');
  assert.ok(player.volume < 0.5);
  speech.speakGuidance('Turn right');
  assert.equal(stopped, 2, 'an outdated prompt is cut, not queued');
  spoken[0].o.onStopped();
  assert.ok(player.volume < 0.5, 'the old prompt ending does not end the new one');
  spoken[1].o.onDone();
  assert.equal(player.volume, 1);
  speech.speakGuidance('Lost callback', 20);
  await tick(60);
  assert.equal(player.volume, 1);
});

