// Phase 4 (music), behavioural: T-141, T-146, T-149, T-150, T-152, T-154,
// T-161, T-168, T-170. Real modules with fake players and network.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadGraph, readSrc, deferred, tick } = require('./helpers/harness');

const M = 'frontend/src/services/music/';
const quiet = (t) => t.mock.method(console, 'warn', () => {});

// ── fakes ────────────────────────────────────────────────────────────
function fakeExpoAudio() {
  const players = [];
  const createAudioPlayer = (src) => {
    const p = {
      uri: src.uri, isLoaded: false, playing: false, duration: 0, currentTime: 0, subs: new Set(),
      seekGate: null,
      play() { p.playing = true; },
      pause() { p.playing = false; },
      replace(s) { p.uri = s.uri; p.isLoaded = false; p.playing = false; },
      remove() {},
      setPlaybackRate() {},
      async seekTo(s) { if (p.seekGate) await p.seekGate.promise; p.currentTime = s; },
      addListener(_n, fn) { p.subs.add(fn); return { remove: () => p.subs.delete(fn) }; },
      load() {
        p.isLoaded = true; p.duration = 200;
        for (const fn of [...p.subs]) fn({ isLoaded: true, duration: 200, currentTime: 0, playing: p.playing });
      },
    };
    players.push(p);
    return p;
  };
  return { players, module: { createAudioPlayer, setAudioModeAsync: async () => {} } };
}

function music({ api } = {}) {
  const audio = fakeExpoAudio();
  const stubs = {
    'expo-audio': audio.module,
    '@react-native-community/netinfo': { __esModule: true, default: { fetch: async () => ({ type: 'wifi' }) } },
    '@react-native-async-storage/async-storage': {
      __esModule: true, default: { getItem: async () => null, setItem: async () => {} },
    },
    [`${M}spotifyAuthService`]: {
      getValidSpotifyAccessToken: async () => 'token',
      getStoredSpotifyTokens: async () => ({ product: 'premium' }),
    },
    [`${M}musicNet`]: {
      fetchWithTimeout: api, fetchWithTimeoutRetry: api, parseRetryAfterMs: () => undefined,
    },
  };
  const g = loadGraph(`${M}UnifiedMusicService.ts`, { stubs });
  const service = g.unifiedMusicService;
  return { audio, service, youtube: service.getProvider('youtube'), spotify: service.getProvider('spotify') };
}

function fakeBridge(yt, { confirm = true } = {}) {
  const b = {
    playing: false, plays: 0, pauses: 0, confirm, playGate: null, seekGate: null, cueGates: [],
    async play() { b.plays++; b.playing = true; await null; if (b.confirm) yt.onPlayerStateChange('playing'); },
    async pause() { b.pauses++; b.playing = false; await null; if (b.confirm) yt.onPlayerStateChange('paused'); },
    async seekTo() { if (b.seekGate) await b.seekGate.promise; },
    async getCurrentTime() { return 1; },
    async getDuration() { return 200; },
    async cueVideo() { return true; },
    isReady: () => true, hasEverBeenReady: () => true, getVideoId: () => '',
  };
  yt.registerBridge(b);
  return b;
}

const track = (over) => ({ id: 'aud1', title: 'T', artist: 'A', thumbnail: '', duration: 200, source: 'audius', ...over });
const ytTrack = (id = 'dQw4w9WgXcQ') => track({ id, youtubeVideoId: id, source: 'youtube' });
const SP = 'spotify:track:' + 'a'.repeat(22);
const spTrack = (c = 'a') => track({ id: c.repeat(22), uri: 'spotify:track:' + c.repeat(22), source: 'spotify' });

// ── T-141 ────────────────────────────────────────────────────────────
test('T-141 Audius: a pause survives the stale-link retry', async (t) => {
  quiet(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const { audio, service } = music();
  assert.equal(
    await service.play(track({ audioUrl: 'https://cn1.audius.co/stale' }), 0, undefined, { immediate: true }), true);
  const p = audio.players[0];
  await service.pause();
  t.mock.timers.tick(12001); // the stale link never loads: canonical retry
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.match(p.uri, /api\.audius\.co/);
  assert.equal(p.playing, false, 'retry must not restart a paused song');
  p.load();
});

test('T-141 Audius: a pause during the start seek wins', async () => {
  const { audio, service } = music();
  const prep = service.prepare(track());
  await tick();
  audio.players[0].load();
  assert.equal(await prep, true);
  audio.players[0].seekGate = deferred();
  const started = service.playPrepared('aud1', 5000);
  await service.pause();
  audio.players[0].seekGate.resolve();
  assert.equal(await started, false);
  assert.equal(audio.players[0].playing, false);
});

test('T-141 Audius: a pause while the song is still loading wins', async () => {
  const { audio, service } = music();
  const started = service.play(track());
  await tick();
  await service.pause();
  audio.players[0].load();
  assert.equal(await started, false);
  assert.equal(audio.players[0].playing, false);
});

test('T-141 YouTube: the start confirmation never replays after a pause', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const { service, youtube } = music();
  const b = fakeBridge(youtube, { confirm: false });
  assert.equal(await service.prepare(ytTrack()), true);
  const started = service.playPrepared('dQw4w9WgXcQ', 0);
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(b.plays, 1);
  const paused = service.pause();
  let done = false;
  void Promise.all([started, paused]).then(() => { done = true; });
  for (let i = 0; i < 60 && !done; i++) {
    t.mock.timers.tick(250);
    for (let k = 0; k < 10; k++) await Promise.resolve();
  }
  assert.equal(b.plays, 1, 'no second play command');
  assert.equal(await started, false);
  assert.equal(youtube.getActiveTrack().status, 'paused');
});

test('T-141 YouTube: an unconfirmed pause never pauses a later resume', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const { service, youtube } = music();
  const b = fakeBridge(youtube);
  await service.prepare(ytTrack());
  await service.playPrepared('dQw4w9WgXcQ', 0);
  b.confirm = false;
  const paused = service.pause();
  await Promise.resolve();
  b.confirm = true;
  await service.resume();
  youtube.onPlayerStateChange('paused'); // the old pause lands late
  let done = false;
  void paused.then(() => { done = true; });
  for (let i = 0; i < 20 && !done; i++) {
    t.mock.timers.tick(250);
    for (let k = 0; k < 10; k++) await Promise.resolve();
  }
  assert.equal(b.playing, true);
  assert.equal(youtube.getActiveTrack().status, 'playing');
  await youtube.unload();
});

test('T-141 YouTube: a slow unload never wipes the song picked after it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const { youtube } = music();
  const b = fakeBridge(youtube);
  await youtube.prepare(ytTrack());
  await youtube.playPrepared('dQw4w9WgXcQ', 0);
  b.confirm = false;
  const gone = youtube.unload();
  await youtube.prepare(ytTrack('AAAAAAAAAAA'));
  let done = false;
  void gone.then(() => { done = true; });
  for (let i = 0; i < 20 && !done; i++) {
    t.mock.timers.tick(250);
    for (let k = 0; k < 10; k++) await Promise.resolve();
  }
  assert.equal(youtube.getActiveTrack()?.songId, 'AAAAAAAAAAA');
});

// Spotify Connect: `speaker` is what the phone is really doing.
function connect() {
  const s = { playing: null, log: [], playGate: null, devicesGate: null };
  s.api = async (url, init = {}) => {
    const u = String(url);
    const res = (status, body = {}) => ({
      ok: status < 300, status, json: async () => body, text: async () => '', headers: { get: () => null },
    });
    if (u.includes('/devices')) {
      const gate = s.devicesGate; s.devicesGate = null;
      if (gate) await gate.promise;
      return res(200, { devices: [{ id: 'phone', name: 'P', type: 'Smartphone', is_active: true }] });
    }
    if (u.includes('/player/play')) {
      s.log.push('play');
      const gate = s.playGate; s.playGate = null;
      if (gate) await gate.promise;
      s.playing = init.body ? JSON.parse(init.body).uris[0] : s.playing || SP;
      return res(204);
    }
    if (u.includes('/pause')) { s.log.push('pause'); s.playing = null; return res(204); }
    return res(200, { is_playing: !!s.playing, progress_ms: 0, item: {} });
  };
  return s;
}

for (const how of ['pause', 'unload']) {
  test(`T-141 Spotify: ${how} while the play request is in flight wins`, async () => {
    const s = connect();
    const { service, spotify } = music({ api: s.api });
    assert.equal(await service.prepare(spTrack()), true);
    const gate = (s.playGate = deferred());
    const started = service.playPrepared('a'.repeat(22), 0);
    await tick();
    await service[how]();
    gate.resolve();
    assert.equal(await started, false);
    await tick();
    assert.equal(s.playing, null, 'phone must be silent');
    await spotify.unload();
  });
}

test('T-146 Spotify: the last pick wins when two prepares overlap', async () => {
  const s = connect();
  const { spotify } = music({ api: s.api });
  const gate = (s.devicesGate = deferred());
  const first = spotify.prepare(spTrack('a'));
  await tick();
  assert.equal(await spotify.prepare(spTrack('b')), true);
  gate.resolve();
  assert.equal(await first, false);
  assert.equal(spotify.getActiveTrack().songId, 'b'.repeat(22));
});

test('T-141/T-150: a slow provider switch never takes over from a newer pick', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const s = connect();
  const { audio, service, youtube } = music({ api: s.api });
  const b = fakeBridge(youtube);
  await service.prepare(ytTrack());
  await service.playPrepared('dQw4w9WgXcQ', 0);
  b.confirm = false; // the old player is slow to stop
  const older = service.prepare(spTrack());
  const newer = service.play(track(), 0, undefined, { immediate: true });
  let done = false;
  void Promise.all([older, newer]).then(() => { done = true; });
  for (let i = 0; i < 40 && !done; i++) {
    t.mock.timers.tick(250);
    for (let k = 0; k < 20; k++) await Promise.resolve();
  }
  assert.equal(await older, false);
  assert.equal(await newer, true);
  assert.equal(service.getActiveTrack().songId, 'aud1');
  await service.pause();
  assert.equal(audio.players[0].playing, false, 'pause reaches the song that is playing');
  audio.players[0].load();
});

// ── T-149 / T-152 ────────────────────────────────────────────────────
const cm = () => loadGraph(`${M}crossMatch.ts`);
const searchers = (audius, youtube) => ({ searchAudius: async () => audius, searchYouTube: async () => youtube });
const row = (id, title, artist, duration) => ({ id, title, artist, duration });

test('T-152: a cover, live, remix or sped-up copy is never used for the song', async () => {
  for (const bad of ['Halo (Cover)', 'Halo - Live at Wembley', 'Halo (DJ X Remix)', 'Halo sped up', 'Halo Karaoke Version']) {
    const r = await cm().resolveCrossMatch('Halo', 'Beyoncé', searchers([row('x1x', bad, 'Beyonce', 261)], []), { durationSec: 261 });
    assert.equal(r, null, bad);
  }
});

test('T-152: a different song, artist or length is refused; the right one further down is used', async () => {
  const good = row('good1', 'Halo', 'Beyonce', 262);
  const list = [row('w1w', 'Hello', 'Beyonce', 261), row('w2w', 'Halo', 'Some Kid', 261), row('w3w', 'Halo', 'Beyoncé', 180), good];
  const r = await cm().resolveCrossMatch('Halo', 'Beyoncé', searchers(list, []), { durationSec: 261 });
  assert.match(r.audioUrl, /good1/);
});

test('T-152: ordinary uploads of the right song still match', async () => {
  const yt = (title, artist, d) => [{ id: 'dQw4w9WgXcQ', title, artist, duration: d }];
  for (const [title, artist, dur, list] of [
    ['Kesariya (From "Brahmastra")', 'Pritam, Arijit Singh', 268, yt('Kesariya - Brahmāstra | Ranbir Kapoor | Arijit Singh', 'Sony Music India', 272)],
    ['Blinding Lights', 'The Weeknd', 200, yt('The Weeknd - Blinding Lights (Official Audio)', 'TheWeekndVEVO', 202)],
    ['Wonderwall - Remastered', 'Oasis', 258, yt('Oasis - Wonderwall (Official Video)', 'Oasis', 279)],
    ['Live Forever', 'Oasis', 276, yt('Oasis - Live Forever', 'Oasis', 277)],
    ['केसरिया', 'Arijit Singh', 268, yt('Kesariya Full Song', 'Arijit Singh', 268)],
  ]) {
    const r = await cm().resolveCrossMatch(title, artist, searchers([], list), { durationSec: dur });
    assert.equal(r?.kind, 'youtube', title);
  }
});

test('T-149/T-152: live and studio versions do not share a cache entry', async () => {
  const m = cm();
  const s = searchers([row('studio', 'Halo', 'Beyonce', 261), row('liveone', 'Halo (Live)', 'Beyonce', 300)], []);
  assert.match((await m.resolveCrossMatch('Halo', 'Beyonce', s, { durationSec: 261 })).audioUrl, /studio/);
  assert.match((await m.resolveCrossMatch('Halo (Live)', 'Beyonce', s, { durationSec: 300 })).audioUrl, /liveone/);
});

test('T-170: the background copy must be the same recording', async () => {
  const load = (results) =>
    loadGraph(`${M}backgroundSafeRouting.ts`, {
      stubs: {
        'frontend/src/services/supabaseClient': { authFetch: async (u) => ({ ok: true, json: async () => (u.includes('/search') ? results : {}) }) },
        'frontend/src/services/audioPlayerService': {},
        [`${M}spotifyAuthService`]: { isSpotifyConnected: async () => false },
      },
    });
  const song = { id: 'dQw4w9WgXcQ', title: 'Halo', artist: 'Beyonce', duration: 261, source: 'youtube' };
  assert.deepEqual(await load([row('w1w', 'Halo (Remix)', 'Beyonce', 190)]).resolveBackgroundSafeCandidates(song), []);
  const ok = await load([row('w1w', 'Halo (Live)', 'Beyonce', 261), row('good1', 'Halo', 'Beyonce', 262)]).resolveBackgroundSafeCandidates(song);
  assert.match(ok[0].track.audioUrl, /good1/);
});

// ── T-154 ────────────────────────────────────────────────────────────
test('T-154: fallback search rows keep their true source', () => {
  const f = loadGraph(`${M}searchFallback.ts`);
  const [y] = f.youtubeFallbackSongs([{ id: 'dQw4w9WgXcQ', title: 'A &amp; B', artist: 'C' }]);
  assert.deepEqual([y.source, y.youtubeVideoId, y.uri, y.title], ['youtube', 'dQw4w9WgXcQ', undefined, 'A & B']);
  const [a] = f.audiusFallbackSongs([{ id: 'D7KyD', title: 'x', audioUrl: 'https://cn.audius.co/1', uri: 'junk' }]);
  assert.deepEqual([a.source, a.uri, a.audioUrl], ['audius', undefined, 'https://cn.audius.co/1']);
  const [i] = f.itunesFallbackSongs({ results: [{ trackId: 12345, trackName: 'x', artistName: 'y', previewUrl: 'https://p/30s', trackTimeMillis: 1000 }] });
  assert.deepEqual([i.audioUrl, i.uri], [undefined, undefined], 'a 30 second preview is not the song');
  assert.deepEqual(f.youtubeFallbackSongs([{ id: 'not a video' }, null]), []);
  assert.deepEqual(f.audiusFallbackSongs(null), []);
  assert.deepEqual(f.itunesFallbackSongs({}), []);
});

// ── T-168 ────────────────────────────────────────────────────────────
test('T-168: next/previous wrap; only a car driving alone moves on by itself', () => {
  const q = loadGraph(`${M}musicQueue.ts`);
  const list = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.equal(q.skipTarget(list, 'c', 1).id, 'a');
  assert.equal(q.skipTarget(list, 'a', -1).id, 'c');
  assert.equal(q.skipTarget(list, 'gone', 1).id, 'a');
  assert.equal(q.skipTarget([], 'a', 1), undefined);
  assert.equal(q.autoAdvanceTarget({ list, songId: 'a', othersConnected: false }).id, 'b');
  assert.equal(q.autoAdvanceTarget({ list, songId: 'c', othersConnected: false }), undefined);
  assert.equal(q.autoAdvanceTarget({ list, songId: 'a', othersConnected: true }), undefined);
});

// ── T-161 ────────────────────────────────────────────────────────────
test('T-161: a slow-ticking authority is given time; a fast one is replaced as before', () => {
  const G = loadGraph(`${M}groupSync.ts`);
  const roster = ['a', 'b', 'c'];
  const slow = G.electionSilenceMs(2500);
  assert.equal(slow, 10_000);
  assert.equal(G.electionSilenceMs(1000), 5000);
  assert.equal(G.electionSilenceMs(undefined), 5000);
  assert.equal(G.electionSilenceMs(9e9), 10_000, 'a hostile value cannot hold the lease');
  assert.equal(G.electionSilenceMs(-1), 5000);
  // weak link: two ticks in a row arrive late or are lost
  assert.equal(G.electionClaimant(roster, 'a', 6000, slow), null);
  assert.equal(G.electionClaimant(roster, 'a', 10_001, slow), 'b');
  assert.equal(G.electionClaimant(roster, 'a', 15_001, slow), 'c');
  assert.equal(G.electionClaimant(roster, 'a', 5001), 'b');
});

test('T-161: a claim the old authority missed is repeated until it stops ticking', () => {
  const G = loadGraph(`${M}groupSync.ts`);
  const lease = { eventId: 'e1', previousAuthorityUserId: 'a', lastSentAtMs: 0 };
  const at = (over, now = 5000) => G.shouldRepeatLeaseClaim({ lease, tickEventId: 'e1', tickAuthorityUserId: 'a', nowMs: now, ...over });
  assert.equal(at({}), true);
  assert.equal(at({}, 500), false, 'throttled');
  assert.equal(at({ tickEventId: 'old' }), false);
  assert.equal(at({ tickAuthorityUserId: 'c' }), false);
  assert.equal(at({ lease: null }), false);
});

// ── T-166 ────────────────────────────────────────────────────────────
test('T-166: a reconnecting car finds its own copy, never the partner link', async () => {
  const R = loadGraph(`${M}receiverTrack.ts`);
  const s = searchers([{ ...row('good1', 'Halo', 'Beyonce', 261), audioUrl: 'https://cn.audius.co/ok' }], []);
  const evil = 'https://evil.example/x.mp3';
  const sp = await R.resolveReceiverTrack({ ...spTrack(), title: 'Halo', artist: 'Beyonce', duration: 261, audioUrl: evil }, s);
  assert.deepEqual([sp.audioUrl, sp.id, sp.uri], ['https://cn.audius.co/ok', 'a'.repeat(22), SP]);
  const none = await R.resolveReceiverTrack({ ...spTrack(), title: 'Nope', artist: 'X', audioUrl: evil }, s);
  assert.deepEqual([none.audioUrl, none.youtubeVideoId, none.uri], [undefined, undefined, SP], 'Connect is still possible');
  const au = await R.resolveReceiverTrack(track({ audioUrl: evil }), s);
  assert.match(au.audioUrl, /^https:\/\/api\.audius\.co\/v1\/tracks\/aud1\/stream/);
  const yt = await R.resolveReceiverTrack({ ...ytTrack(), audioUrl: evil }, s);
  assert.deepEqual([yt.youtubeVideoId, yt.audioUrl], ['dQw4w9WgXcQ', undefined]);
});

// ── wiring (the behaviour is proven above) ───────────────────────────
test('Phase 4 wiring: screens and context use the tested pieces', () => {
  const ac = readSrc('frontend/src/context/AppContext.tsx');
  const mt = readSrc('frontend/src/components/MusicTab.tsx');
  assert.equal(ac.match(/resolveReceiverTrack\(/g).length, 2, 'invite and snapshot');
  assert.ok(ac.includes('shouldRepeatLeaseClaim({') && ac.includes('electionSilenceMs('));
  assert.ok(ac.includes('intervalMs: tickIntervalMs(connectionQualityRef.current)'));
  assert.ok(mt.includes('othersConnected: othersConnectedRef.current'));
  assert.ok(mt.includes('othersConnectedRef.current = !!partner?.isConnected || groupConnected'));
  assert.ok(!mt.includes("source: 'spotify' as const,\n                    uri: undefined"));
  assert.ok(!readSrc('frontend/src/navigation/RootNavigator.tsx').includes('name="MusicSearch"'));
});
