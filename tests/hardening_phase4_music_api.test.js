// Phase 4 music backend: T-172 to T-175, through the real router and
// services with a fake YouTube and a fake Redis.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { loadGraph, deferred } = require('./helpers/harness');

const B = 'backend/src/';
async function api(t, { pro = () => false, upstream } = {}) {
  const env = { YOUTUBE_API_KEY: 'k', YOUTUBE_USER_DAILY_SEARCH_CAP: '1', YOUTUBE_DAILY_QUOTA_BUDGET: '1000' };
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const counters = new Map();
  const realFetch = global.fetch;
  const upstreamUrls = [];
  global.fetch = async (url, init) => {
    if (String(url).startsWith('http://127.0.0.1')) return realFetch(url, init);
    upstreamUrls.push(new URL(String(url)));
    return upstream(new URL(String(url)));
  };
  const redis = {
    get: async () => null, set: async () => {}, del: async () => {},
    incrementBy: async (k, n) => { counters.set(k, (counters.get(k) || 0) + n); return counters.get(k); },
  };
  const pass = (_q, _s, next) => next();
  const limiters = new Proxy({}, { get: (_t, k) => (k === '__esModule' ? true : pass) });
  const router = loadGraph(`${B}routes/youtubeMusic.ts`, {
    stubs: {
      [`${B}services/redisService`]: { __esModule: true, default: redis },
      [`${B}middleware/auth`]: { requireAuth: (q, _s, next) => { q.userId = q.headers['x-user']; next(); } },
      [`${B}middleware/rateLimit`]: limiters,
      [`${B}services/proAccess`]: { userHasProAccess: async (id) => pro(id) },
      [`${B}services/supabaseClient`]: {},
    },
  }).default;
  const express = require(require.resolve('express', { paths: ['backend'] }));
  const server = http.createServer(express().use('/m', router));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'warn', () => {});
  t.after(() => {
    server.close();
    global.fetch = realFetch;
    for (const [k, v] of Object.entries(before)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  });
  const get = async (path, user = 'u1') => {
    const r = await realFetch(`http://127.0.0.1:${server.address().port}/m${path}`, { headers: { 'x-user': user } });
    return { status: r.status, headers: r.headers, body: await r.json() };
  };
  return { get, upstreamUrls, counters };
}
const hit = { items: [{ id: { videoId: 'dQw4w9WgXcQ' }, snippet: { title: 'S', channelTitle: 'A', thumbnails: {} } }] };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

test('T-172: YouTube needs Pro, and no spelling of the parameter gets round it', async (t) => {
  const a = await api(t, { upstream: () => json({ data: [], items: [] }) });
  for (const p of ['/search?q=hello&source=youtube', '/trending?source=youtube']) {
    const r = await a.get(p);
    assert.deepEqual([r.status, r.body.code], [403, 'PRO_REQUIRED']);
  }
  for (const s of ['source=youtube&source=youtube', 'source[]=youtube', 'source=YouTube', 'source=youtube%20', 'source[x]=youtube', 'source=audius&source=youtube']) {
    for (const p of ['/search?q=hello&', '/trending?']) await a.get(p + s);
  }
  assert.equal(a.upstreamUrls.filter((u) => u.hostname.includes('googleapis')).length, 0);
});

test('T-172: Audius is free, and a huge query is cut before it goes out', async (t) => {
  const a = await api(t, { pro: () => true, upstream: (u) => json(u.hostname.includes('googleapis') ? hit : { data: [] }) });
  assert.equal((await a.get('/search?q=hello&source=audius')).status, 200);
  await a.get(`/search?source=youtube&q=${'x'.repeat(5000)}`);
  const yt = a.upstreamUrls.find((u) => u.hostname.includes('googleapis'));
  assert.ok(yt.searchParams.get('q').length < 260);
});

test('T-173: one driver over their limit does not fail another who searched the same words', async (t) => {
  const gate = deferred();
  const a = await api(t, { pro: async (id) => { if (id === 'u2') await gate.promise; return true; }, upstream: () => json(hit) });
  assert.equal((await a.get('/search?q=first&source=youtube', 'u1')).status, 200);
  const svc = a.counters;
  assert.ok([...svc.keys()].some((k) => k.includes('user:u1')));
  gate.resolve();
  const [over, fine] = await Promise.all([a.get('/search?q=second&source=youtube', 'u1'), a.get('/search?q=second&source=youtube', 'u2')]);
  assert.deepEqual([over.status === 200 || over.body.code === 'USER_QUOTA_EXHAUSTED', fine.status], [true, 200]);
});

test('T-173: cached searches cost nothing; answers are never shared by proxies', async (t) => {
  const a = await api(t, { pro: () => true, upstream: () => json(hit) });
  const first = await a.get('/search?q=same&source=youtube');
  await a.get('/search?q=SAME%20&source=youtube');
  assert.equal(a.upstreamUrls.length, 1);
  assert.match(first.headers.get('cache-control'), /^private/);
});

test('T-174: a bad track id is refused before any request', async (t) => {
  const a = await api(t, { upstream: () => json({}) });
  for (const id of ['a', '..%2f..%2fx', 'x'.repeat(65), 'a%20b']) {
    assert.equal((await a.get(`/play/${id}`)).status, 400, id);
  }
  assert.equal(a.upstreamUrls.length, 0);
});

test('T-173: a follower retries when the shared search failed on the leader limit', async () => {
  const gate = deferred();
  const used = new Map();
  const realFetch = global.fetch;
  const key = process.env.YOUTUBE_API_KEY; const cap = process.env.YOUTUBE_USER_DAILY_SEARCH_CAP;
  process.env.YOUTUBE_API_KEY = 'k'; process.env.YOUTUBE_USER_DAILY_SEARCH_CAP = '1';
  global.fetch = async () => json(hit);
  try {
    const S = loadGraph(`${B}services/youtubeSearchService.ts`, {
      stubs: { [`${B}services/redisService`]: { __esModule: true, default: {
        get: async () => null, set: async () => {},
        incrementBy: async (k, n) => {
          if (k.includes('user:over')) { await gate.promise; return 99; }
          used.set(k, (used.get(k) || 0) + n); return used.get(k);
        },
      } } },
    });
    const leader = S.searchYouTubeResult('same words', 'over').catch((e) => e.code);
    await new Promise((r) => setTimeout(r, 10));
    const follower = S.searchYouTubeResult('same words', 'fine');
    await new Promise((r) => setTimeout(r, 10));
    gate.resolve();
    assert.equal(await leader, 'USER_QUOTA_EXHAUSTED');
    assert.equal((await follower).results.length, 1);
  } finally {
    global.fetch = realFetch;
    for (const [k, v] of [['YOUTUBE_API_KEY', key], ['YOUTUBE_USER_DAILY_SEARCH_CAP', cap]]) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
});
