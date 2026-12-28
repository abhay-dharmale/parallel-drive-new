const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');
const ts = require(path.join(repoRoot, 'frontend/node_modules/typescript'));

// Behavioural tests: transpile the REAL TypeScript modules and run
// them with mock fetch / stubbed platform imports (PR #35). String
// contracts are used only for wiring that needs a device to observe.
function loadModule(rel, stubs = {}) {
  const src = readSrc(rel);
  const out = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const m = { exports: {} };
  const localRequire = (id) => {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    throw new Error(`unstubbed import ${id} in ${rel}`);
  };
  new Function('module', 'exports', 'require', out)(m, m.exports, localRequire);
  return m.exports;
}

const spotifyConnect = loadModule('frontend/src/services/music/spotifyConnect.ts');
const musicNet = loadModule('frontend/src/services/music/musicNet.ts');
const syncTiming = loadModule('frontend/src/services/music/syncTiming.ts');
const crossMatch = loadModule('frontend/src/services/music/crossMatch.ts', {
  './recordingMatch': loadModule('frontend/src/services/music/recordingMatch.ts'),
});
const validation = loadModule('frontend/src/services/music/validation.ts');

function jsonResponse(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    clone() {
      return this;
    },
  };
}

test('PR #35 music reliability + latency', async (t) => {
  await t.test('device selection: active, wakeable phone, ambiguity, speakers', () => {
    const { selectConnectDevice } = spotifyConnect;
    // Active device used as-is, even a speaker the user chose.
    let sel = selectConnectDevice([
      { id: 'spk', type: 'Speaker', is_active: true },
      { id: 'ph', type: 'Smartphone', is_active: false },
    ]);
    assert.equal(sel.ok, true);
    assert.equal(sel.choice.deviceId, 'spk');
    assert.equal(sel.choice.needsTransfer, false);

    // The solo-session evidence: phone present but inactive.
    sel = selectConnectDevice([{ id: 'ph', type: 'Smartphone', is_active: false }]);
    assert.equal(sel.ok, true);
    assert.equal(sel.choice.needsTransfer, true);
    assert.equal(sel.choice.reason, 'only_phone');

    // Inactive speaker/TV/computer are never transfer targets (R2-2).
    sel = selectConnectDevice([
      { id: 'spk', type: 'Speaker', is_active: false },
      { id: 'tv', type: 'TV', is_active: false },
      { id: 'pc', type: 'Computer', is_active: false },
    ]);
    assert.deepEqual(sel, { ok: false, reason: 'no_phone' });

    assert.deepEqual(selectConnectDevice([]), { ok: false, reason: 'no_devices' });

    // Two inactive phones: ambiguous without last-used, resolved with it.
    const two = [
      { id: 'ph1', type: 'Smartphone', is_active: false },
      { id: 'ph2', type: 'Smartphone', is_active: false },
    ];
    assert.deepEqual(selectConnectDevice(two), { ok: false, reason: 'ambiguous_phones' });
    sel = selectConnectDevice(two, 'ph2');
    assert.equal(sel.choice.deviceId, 'ph2');
    assert.equal(sel.choice.reason, 'last_used_phone');

    // Restricted devices never qualify.
    sel = selectConnectDevice([
      { id: 'ph', type: 'Smartphone', is_active: false, is_restricted: true },
    ]);
    assert.equal(sel.ok, false);
  });

  await t.test('spotify error taxonomy distinguishes causes', () => {
    const { classifySpotifyPlaybackError, isKnownFreeProduct } = spotifyConnect;
    assert.equal(isKnownFreeProduct(undefined), false, 'hidden plan is unknown, not free');
    assert.equal(isKnownFreeProduct('free'), true);
    assert.equal(isKnownFreeProduct('premium'), false);

    let e = classifySpotifyPlaybackError(
      403,
      JSON.stringify({ error: { message: 'Premium required', reason: 'PREMIUM_REQUIRED' } }),
      { product: undefined }
    );
    assert.equal(e.kind, 'premium_required');
    assert.match(e.message, /hidden/);

    e = classifySpotifyPlaybackError(404, JSON.stringify({ error: { message: 'Device not found' } }));
    assert.equal(e.kind, 'no_device');
    assert.equal(e.action, 'open_spotify');

    e = classifySpotifyPlaybackError(401, '{}');
    assert.equal(e.kind, 'auth_expired');
    assert.equal(e.action, 'reconnect_spotify');

    e = classifySpotifyPlaybackError(
      403,
      JSON.stringify({ error: { message: 'User not registered in the Developer Dashboard' } }),
      { product: 'premium' }
    );
    assert.equal(e.kind, 'forbidden');
    assert.match(e.message, /Developer Dashboard/);

    e = classifySpotifyPlaybackError(429, '{}');
    assert.equal(e.kind, 'rate_limited');
    assert.equal(e.fallbackEligible, false);
  });

  await t.test('musicNet: GET retry, no POST retry, timeout, abort, classification', async () => {
    let calls = 0;
    const flaky = async () => {
      calls++;
      return calls === 1 ? jsonResponse(500, {}) : jsonResponse(200, { ok: true });
    };
    let res = await musicNet.fetchWithTimeoutRetry('https://x.test/a', {}, {
      fetchFn: flaky,
      sleep: async () => {},
    });
    assert.equal(res.status, 200);
    assert.equal(calls, 2, 'GET retried once on 5xx');

    calls = 0;
    res = await musicNet.fetchWithTimeoutRetry(
      'https://x.test/a',
      { method: 'PUT' },
      { fetchFn: flaky, sleep: async () => {} }
    );
    assert.equal(res.status, 500);
    assert.equal(calls, 1, 'non-GET never auto-retried');

    // 4xx is final.
    calls = 0;
    res = await musicNet.fetchWithTimeoutRetry('https://x.test/a', {}, {
      fetchFn: async () => {
        calls++;
        return jsonResponse(403, { code: 'QUOTA_EXHAUSTED' });
      },
      sleep: async () => {},
    });
    assert.equal(calls, 1);
    assert.equal(musicNet.classifyHttpError(403, 'QUOTA_EXHAUSTED').code, 'quota');
    assert.equal(musicNet.classifyHttpError(401).code, 'auth');
    assert.equal(musicNet.classifyHttpError(503, 'NOT_CONFIGURED').code, 'not_configured');
    assert.equal(musicNet.classifyHttpError(504).code, 'timeout');

    // Timeout is typed, caller abort propagates untouched.
    await assert.rejects(
      musicNet.fetchWithTimeoutRetry('https://x.test/slow', {}, {
        timeoutMs: 20,
        retries: 0,
        fetchFn: (url, init) =>
          new Promise((_, reject) => {
            init.signal.addEventListener('abort', () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          }),
      }),
      (err) => err.code === 'timeout'
    );
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      musicNet.fetchWithTimeoutRetry('https://x.test/a', {}, {
        signal: controller.signal,
        fetchFn: async () => jsonResponse(200, {}),
      }),
      (err) => err.name === 'AbortError'
    );
  });

  await t.test('sync timing: per-path margins and clock freshness', () => {
    const { startMarginMs, clockOffsetUsable, playbackPathKind } = syncTiming;
    assert.ok(startMarginMs('native', 'native', 100) < 600);
    assert.ok(startMarginMs('connect', 'native', 100) > startMarginMs('native', 'native', 100));
    assert.ok(startMarginMs('native', 'youtube', 100) >= 950);
    assert.ok(startMarginMs('native', null, 100) >= 950, 'unknown receiver path = worst case');
    assert.ok(startMarginMs('native', 'native', 100000) <= 700, 'RTT allowance capped');
    assert.equal(clockOffsetUsable(0, 1000), false);
    assert.equal(clockOffsetUsable(1000, 1000 + 60_000), true);
    assert.equal(clockOffsetUsable(1000, 1000 + 10 * 60_000), false);
    assert.equal(playbackPathKind({ source: 'spotify' }), 'connect');
    assert.equal(playbackPathKind({ source: 'spotify', audioUrl: 'https://x' }), 'native');
    assert.equal(playbackPathKind({ source: 'youtube' }), 'youtube');
  });

  await t.test('cross-match: parallel race, audius preference window, cache', async () => {
    crossMatch.clearCrossMatchCache();
    // Wide gaps: a busy machine must not decide who answers first.
    let audiusMs = 3000;
    const delay = (ms, v) => new Promise((r) => setTimeout(() => r(v), ms));
    let audiusCalls = 0;
    const searchers = {
      searchAudius: async () => {
        audiusCalls++;
        return delay(audiusMs, [{ id: 'aud1', title: 'Song', artist: 'Artist', duration: 200 }]);
      },
      searchYouTube: async () => delay(10, [{ id: 'dQw4w9WgXcQ', youtubeVideoId: 'dQw4w9WgXcQ', title: 'Artist - Song' }]),
    };
    // Short grace: ready YouTube wins over slow Audius.
    let result = await crossMatch.resolveCrossMatch('Song', 'Artist', searchers, { graceMs: 30 });
    assert.equal(result.kind, 'youtube');
    // Cached: no new searches.
    result = await crossMatch.resolveCrossMatch('Song', 'Artist', searchers, { graceMs: 30 });
    assert.equal(audiusCalls, 1);

    crossMatch.clearCrossMatchCache();
    // Long grace: Audius (native/background-safe) preferred.
    audiusMs = 60;
    result = await crossMatch.resolveCrossMatch('Song', 'Artist', searchers, { graceMs: 5000 });
    assert.equal(result.kind, 'audius');
    assert.match(result.audioUrl, /api\.audius\.co\/v1\/tracks\/aud1\/stream/);
  });

  await t.test('SpotifyProvider: inactive phone is transferred then played', async () => {
    const calls = [];
    global.fetch = async (url, init = {}) => {
      calls.push({ url: String(url), method: init.method || 'GET', body: init.body });
      if (String(url).endsWith('/me/player/devices')) {
        return jsonResponse(200, {
          devices: [{ id: 'phone1', name: 'Pixel', type: 'Smartphone', is_active: false }],
        });
      }
      if (String(url).endsWith('/me/player') && init.method === 'PUT') {
        return jsonResponse(204, '');
      }
      if (String(url).includes('/me/player/play')) return jsonResponse(204, '');
      return jsonResponse(404, {});
    };
    const providerModule = loadModule('frontend/src/services/music/SpotifyProvider.ts', {
      '@react-native-async-storage/async-storage': {
        __esModule: true,
        default: { getItem: async () => null, setItem: async () => {} },
      },
      './types': {},
      './spotifyAuthService': {
        getValidSpotifyAccessToken: async () => 'tok',
        getStoredSpotifyTokens: async () => ({ product: undefined }), // plan hidden
      },
      './AudiusProvider': { audiusProvider: { prepare: async () => false } },
      './validation': validation,
      './spotifyConnect': spotifyConnect,
      './musicNet': musicNet,
    });
    const provider = new providerModule.SpotifyProvider();
    const track = {
      id: '4uLU6hMCjMI75M1A2tKUQC',
      title: 'Song',
      artist: 'Artist',
      thumbnail: '',
      duration: 200,
      source: 'spotify',
      uri: 'spotify:track:4uLU6hMCjMI75M1A2tKUQC',
    };
    assert.equal(await provider.prepare(track), true, 'prepare arms inactive phone');
    assert.equal(await provider.playPrepared(track.id, 0), true);
    const transfer = calls.find((c) => c.url.endsWith('/me/player') && c.method === 'PUT');
    assert.ok(transfer, 'transfer endpoint called');
    assert.deepEqual(JSON.parse(transfer.body), { device_ids: ['phone1'], play: false });
    const play = calls.find((c) => c.url.includes('/me/player/play'));
    assert.ok(play.url.includes('device_id=phone1'));
    await provider.unload();
  });

  await t.test('SpotifyProvider: no device and premium failures are typed', async () => {
    const makeProvider = (fetchImpl, product) => {
      global.fetch = fetchImpl;
      return loadModule('frontend/src/services/music/SpotifyProvider.ts', {
        '@react-native-async-storage/async-storage': {
          __esModule: true,
          default: { getItem: async () => null, setItem: async () => {} },
        },
        './types': {},
        './spotifyAuthService': {
          getValidSpotifyAccessToken: async () => 'tok',
          getStoredSpotifyTokens: async () => ({ product }),
        },
        './AudiusProvider': { audiusProvider: { prepare: async () => false } },
        './validation': validation,
        './spotifyConnect': spotifyConnect,
        './musicNet': musicNet,
      });
    };
    const track = {
      id: '4uLU6hMCjMI75M1A2tKUQC',
      title: 'Song',
      artist: 'Artist',
      thumbnail: '',
      duration: 200,
      source: 'spotify',
      uri: 'spotify:track:4uLU6hMCjMI75M1A2tKUQC',
    };

    let mod = makeProvider(async () => jsonResponse(200, { devices: [] }), undefined);
    let provider = new mod.SpotifyProvider();
    assert.equal(await provider.prepare(track), false);
    assert.equal(provider.getLastError().kind, 'no_device');
    assert.equal(provider.getLastError().action, 'open_spotify');

    // Known-free fails fast without a device lookup.
    let fetchCalls = 0;
    mod = makeProvider(async () => {
      fetchCalls++;
      return jsonResponse(200, { devices: [] });
    }, 'free');
    provider = new mod.SpotifyProvider();
    assert.equal(await provider.prepare(track), false);
    assert.equal(provider.getLastError().kind, 'premium_required');
    assert.equal(fetchCalls, 0);
  });

  await t.test('backend YouTube: shared cache, singleflight, caps, stale, typed quota', async () => {
    const upstreamError = loadModule('backend/src/services/musicUpstreamError.ts');
    const makeService = (redisSeed = {}) => {
      const store = new Map(Object.entries(redisSeed));
      const redis = {
        __esModule: true,
        default: {
          get: async (k) => (store.has(k) ? store.get(k) : null),
          set: async (k, v) => store.set(k, v),
          incrementBy: async (k, n) => {
            const next = (Number(store.get(k)) || 0) + n;
            store.set(k, String(next));
            return next;
          },
          del: async (k) => store.delete(k),
        },
      };
      return loadModule('backend/src/services/youtubeSearchService.ts', {
        './redisService': redis,
        './musicUpstreamError': upstreamError,
      });
    };
    const chartBody = {
      items: [
        {
          id: 'dQw4w9WgXcQ',
          snippet: { title: 'Song', channelTitle: 'Artist', thumbnails: {} },
          contentDetails: { duration: 'PT3M27S' },
        },
      ],
    };
    const searchBody = {
      items: [
        {
          id: { videoId: 'dQw4w9WgXcQ' },
          snippet: { title: 'Song', channelTitle: 'Artist', thumbnails: {} },
        },
      ],
    };

    process.env.YOUTUBE_API_KEY = 'test-key';
    delete process.env.YOUTUBE_DAILY_QUOTA_BUDGET;
    delete process.env.YOUTUBE_USER_DAILY_SEARCH_CAP;

    // Shared trending cache: two calls, one upstream fetch.
    let fetches = 0;
    global.fetch = async () => {
      fetches++;
      return jsonResponse(200, chartBody);
    };
    let svc = makeService();
    let r1 = await svc.getTrendingYouTubeResult();
    let r2 = await svc.getTrendingYouTubeResult();
    assert.equal(fetches, 1);
    assert.equal(r1.results[0].duration, 207);
    assert.equal(r2.stale, false);

    // Singleflight search: concurrent identical misses, one fetch.
    fetches = 0;
    global.fetch = async () => {
      fetches++;
      await new Promise((r) => setTimeout(r, 30));
      return jsonResponse(200, searchBody);
    };
    svc = makeService();
    const [s1, s2] = await Promise.all([
      svc.searchYouTubeResult('hello song', 'user1'),
      svc.searchYouTubeResult('hello song', 'user1'),
    ]);
    assert.equal(fetches, 1);
    assert.equal(s1.results.length, 1);
    assert.equal(s2.results.length, 1);

    // Per-user daily uncached cap; cached repeat still served.
    process.env.YOUTUBE_USER_DAILY_SEARCH_CAP = '1';
    svc = makeService();
    global.fetch = async () => jsonResponse(200, searchBody);
    await svc.searchYouTubeResult('first query', 'user9');
    await assert.rejects(
      svc.searchYouTubeResult('second query', 'user9'),
      (err) => err.code === 'USER_QUOTA_EXHAUSTED'
    );
    const cachedRepeat = await svc.searchYouTubeResult('first query', 'user9');
    assert.equal(cachedRepeat.results.length, 1, 'cached search bypasses the cap');
    delete process.env.YOUTUBE_USER_DAILY_SEARCH_CAP;

    // Google quota refusal is typed, not an empty list.
    svc = makeService();
    global.fetch = async () =>
      jsonResponse(403, {
        error: { message: 'quota exceeded', errors: [{ reason: 'quotaExceeded' }] },
      });
    await assert.rejects(
      svc.searchYouTubeResult('quota query', 'user2'),
      (err) => err.code === 'QUOTA_EXHAUSTED' && err.httpStatus === 429
    );

    // Stale chart served when the budget is exhausted.
    const staleSeed = {
      'pd:music:yt:trending:v2:IN:stale': JSON.stringify([
        { id: 'x', youtubeVideoId: 'x', title: 'Old', artist: 'A', thumbnail: '', duration: 10, source: 'youtube' },
      ]),
    };
    svc = makeService(staleSeed);
    global.fetch = async () => jsonResponse(500, { error: { message: 'boom' } });
    const staleResult = await svc.getTrendingYouTubeResult();
    assert.equal(staleResult.stale, true);
    assert.equal(staleResult.results[0].title, 'Old');

    // No API key is typed NOT_CONFIGURED, not empty.
    delete process.env.YOUTUBE_API_KEY;
    svc = makeService();
    await assert.rejects(
      svc.getTrendingYouTubeResult(),
      (err) => err.code === 'NOT_CONFIGURED'
    );
  });

  await t.test('wiring contracts: solo Connect-first, invite-parallel, browsing gate', () => {
    const tab = readSrc('frontend/src/components/MusicTab.tsx');
    const soloIdx = tab.indexOf('let outcome = await attemptPlay(unifiedTrack);');
    const fallbackIdx = tab.indexOf('const matched = await crossMatch();');
    assert.ok(soloIdx > 0 && fallbackIdx > soloIdx, 'solo: Connect attempt before cross-match fallback');
    assert.ok(tab.includes('isSpotifyPick && partnerConnected'), 'paired keeps shared-stream-first');
    const inviteIdx = tab.indexOf('broadcastMusicInvite(');
    const prepareIdx = tab.indexOf('const preparePromise = audioService.prepareTrack');
    assert.ok(inviteIdx > 0 && prepareIdx > inviteIdx, 'invite broadcasts while sender prepares');
    assert.ok(tab.includes('Open Spotify'), 'actionable open-spotify banner');
    assert.ok(tab.includes('retryMusicLoad'), 'error banner retries what failed');

    const routes = readSrc('backend/src/routes/youtubeMusic.ts');
    assert.ok(!routes.includes('requireLiveDrive'), 'browsing not paired-gated');
    assert.ok(routes.includes('searchYouTubeResult(query.trim(), req.userId)'));
    assert.ok(routes.includes("'X-Music-Cache'"), 'stale signalling header');

    const ctx = readSrc('frontend/src/context/AppContext.tsx');
    assert.ok(ctx.includes('startMarginMs('), 'adaptive start margin');
    assert.ok(ctx.includes('clockOffsetUsable'), 'non-blocking clock freshness');
    assert.ok(
      ctx.includes("unifiedTrack.source === 'audius'") &&
        ctx.indexOf('/api/music/play/') > ctx.indexOf("STAGE 2"),
      'audius play-resolver only in the audius-only stage, never with a spotify id'
    );
    assert.ok(ctx.includes('backendCrossMatchSearchers()'), 'receiver parallel cross-match');
  });
});
