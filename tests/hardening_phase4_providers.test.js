// Phase 4 provider edges: T-142, T-143, T-144, T-147, T-173.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadGraph, deferred, tick } = require('./helpers/harness');
const M = 'frontend/src/services/music/';

function auth(t, net) {
  t.mock.method(console, 'warn', () => {});
  const store = new Map();
  const real = global.fetch;
  global.fetch = async (u, i) => net(String(u), i);
  const had = process.env.EXPO_PUBLIC_SPOTIFY_CLIENT_ID;
  process.env.EXPO_PUBLIC_SPOTIFY_CLIENT_ID = 'client';
  t.after(() => {
    global.fetch = real;
    if (had === undefined) delete process.env.EXPO_PUBLIC_SPOTIFY_CLIENT_ID;
    else process.env.EXPO_PUBLIC_SPOTIFY_CLIENT_ID = had;
  });
  const A = loadGraph(`${M}spotifyAuthService.ts`, {
    stubs: {
      'expo-secure-store': {
        getItemAsync: async (k) => store.get(k) ?? null,
        setItemAsync: async (k, v) => void store.set(k, v),
        deleteItemAsync: async (k) => void store.delete(k),
      },
      'expo-auth-session': { makeRedirectUri: () => '', AuthRequest: class {}, ResponseType: {}, exchangeCodeAsync: async () => ({}) },
      'expo-web-browser': { maybeCompleteAuthSession: () => {} },
      [`${M}musicNet`]: { fetchWithTimeoutRetry: (u, i) => global.fetch(u, i) },
    },
  });
  return { A, store };
}
const res = (status, body = {}) => ({ ok: status < 300, status, json: async () => body, text: async () => '' });
const tokens = (over) => ({ accessToken: 'old', refreshToken: 'r1', expiresAt: Date.now() + 36e5, scope: '', ...over });

test('T-144: reading the profile never puts back a refresh token Spotify replaced', async (t) => {
  let me = 0;
  const { A } = auth(t, (u) =>
    u.includes('/me') ? (me++ === 0 ? res(401) : res(200, { product: 'premium' }))
      : res(200, { access_token: 'new', refresh_token: 'r2', expires_in: 3600 }));
  await A.saveSpotifyTokens(tokens());
  assert.equal((await A.refreshSpotifyProfile()).product, 'premium');
  const now = await A.getStoredSpotifyTokens();
  assert.deepEqual([now.refreshToken, now.accessToken, now.product], ['r2', 'new', 'premium']);
});

test('T-144: disconnecting while the profile loads stays disconnected', async (t) => {
  const gate = deferred();
  const { A } = auth(t, async () => { await gate.promise; return res(200, { product: 'premium' }); });
  await A.saveSpotifyTokens(tokens());
  const p = A.refreshSpotifyProfile();
  await tick();
  await A.clearSpotifyTokens();
  gate.resolve();
  assert.equal(await p, null);
  assert.equal(await A.isSpotifyConnected(), false);
});

test('T-144: one refresh for many callers; 400 signs out, 500 and no signal do not', async (t) => {
  let calls = 0; let mode = 'ok';
  const { A } = auth(t, async () => {
    calls++;
    if (mode === 'net') throw new TypeError('offline');
    return mode === 'ok' ? res(200, { access_token: 'n', expires_in: 3600 }) : res(mode);
  });
  const soon = () => tokens({ expiresAt: Date.now() + 60_000 }); // inside the 5 minute margin
  await A.saveSpotifyTokens(soon());
  assert.deepEqual(await Promise.all([1, 2, 3].map(() => A.getValidSpotifyAccessToken())), ['n', 'n', 'n']);
  assert.equal(calls, 1);
  for (mode of [500, 'net']) {
    await A.saveSpotifyTokens(soon());
    assert.equal(await A.getValidSpotifyAccessToken(), 'old', `${mode}: the token still works`);
  }
  await A.saveSpotifyTokens(tokens({ expiresAt: Date.now() - 1 }));
  mode = 'net';
  assert.equal(await A.getValidSpotifyAccessToken(), null, 'an expired token is not handed out');
  assert.equal(await A.isSpotifyConnected(), true, 'but the login is kept');
  mode = 400;
  assert.equal(await A.getValidSpotifyAccessToken(), null);
  assert.equal(await A.isSpotifyConnected(), false);
});

test('T-147: the end of a Spotify song, and music the driver started themselves, are told apart', () => {
  const { connectPollOutcome } = loadGraph(`${M}spotifyConnect.ts`);
  const mine = 'spotify:track:' + 'a'.repeat(22);
  const other = 'spotify:track:' + 'b'.repeat(22);
  const at = (uri, is_playing, progress_ms) => ({ is_playing, progress_ms, item: uri && { uri, duration_ms: 200_000 } });
  const run = (data, over = {}) => connectPollOutcome({ startedUri: mine, seen: true, lastPositionMs: 198_800, durationMs: 200_000, data, ...over });
  assert.equal(run(at(mine, true, 5000), { lastPositionMs: 3500 }), 'mine');
  assert.equal(run(at(mine, false, 90_000), { lastPositionMs: 90_000 }), 'mine', 'a plain pause');
  assert.equal(run(at(mine, false, 0)), 'finished');
  assert.equal(run(at(other, true, 200)), 'finished', 'autoplay moved on after our song');
  assert.equal(run(at(other, true, 5000), { lastPositionMs: 60_000 }), 'replaced');
  assert.equal(run(at(other, true, 5000), { seen: false, lastPositionMs: 0 }), 'mine', 'the first poll can lag');
  assert.equal(run({ is_playing: true, progress_ms: 1, item: { uri: other, linked_from: { uri: mine }, duration_ms: 1 } }, { lastPositionMs: 0 }), 'mine');
  assert.equal(run({ is_playing: true, progress_ms: 1, item: null }, { lastPositionMs: 60_000 }), 'mine', 'an advert has no item');
});

test('T-143: a video that starts by itself is stopped; an error is reported for the right song', async () => {
  const { YouTubeProvider } = loadGraph(`${M}YouTubeProvider.ts`);
  const yt = new YouTubeProvider();
  let pauses = 0;
  const seen = [];
  yt.registerBridge({
    play: async () => {}, pause: async () => { pauses++; }, seekTo: async () => {}, getCurrentTime: async () => 0,
    getDuration: async () => 0, cueVideo: async () => true, isReady: () => true, hasEverBeenReady: () => true, getVideoId: () => '',
  });
  const video = { id: 'dQw4w9WgXcQ', youtubeVideoId: 'dQw4w9WgXcQ', title: '', artist: '', thumbnail: '', duration: 0, source: 'youtube' };
  assert.equal(await yt.prepare({ ...video, id: 'x', youtubeVideoId: "x');alert(1)//" }, (s) => seen.push(s)), false);
  assert.equal(await yt.prepare(video, (s) => seen.push(s)), true);
  yt.onPlayerStateChange('playing');
  assert.deepEqual([pauses, seen.length], [1, 0]);
  const w = console.warn; console.warn = () => {};
  yt.onPlayerError('150');
  console.warn = w;
  assert.deepEqual([seen[0].isLoaded, seen[0].songId, seen[0].error], [false, 'dQw4w9WgXcQ', '150']);
  assert.equal(await yt.playPrepared('dQw4w9WgXcQ'), false);
});
