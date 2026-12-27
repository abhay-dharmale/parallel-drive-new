// Hardening pass, Phase 1: identity is never replaced on a transient
// failure (S2, T-001..T-006). Real auth-js client, real
// supabaseClient.ts/authBootstrap.ts; only keystore + network faked.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { repoRoot, loadTsModule, tick, waitFor, deferred } = require('./helpers/harness');

const { createClient } = require(path.join(repoRoot, 'frontend/node_modules/@supabase/supabase-js'));
// auth-js logs every simulated outage through the global console.
console.error = () => {};
console.warn = () => {};
const URL_ = 'https://proj.supabase.co';
const KEY = 'sb-proj-auth-token';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (sub, exp) => `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, exp })}.sig`;
const sessionFor = (id, ttlSec) => {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  return {
    access_token: jwt(id, exp), refresh_token: `r-${id}`, token_type: 'bearer',
    expires_in: ttlSec, expires_at: exp,
    user: { id, aud: 'authenticated', is_anonymous: true, app_metadata: {}, user_metadata: {} },
  };
};
const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function world({ secure = new Map(), legacy = new Map(), refresh, api } = {}) {
  const w = { secure, legacy, minted: 0, requests: [], keystore: null, clients: [] };
  const SecureStore = {
    getItemAsync: async (k) => { await w.keystore?.('get', k); return secure.get(k) ?? null; },
    setItemAsync: async (k, v) => { await w.keystore?.('set', k); secure.set(k, v); },
    deleteItemAsync: async (k) => { await w.keystore?.('del', k); secure.delete(k); },
  };
  const AsyncStorage = {
    getItem: async (k) => legacy.get(k) ?? null,
    setItem: async (k, v) => void legacy.set(k, v),
    removeItem: async (k) => void legacy.delete(k),
  };
  const net = async (input, init) => {
    const url = String(input?.url ?? input);
    w.requests.push({ url, auth: init?.headers?.Authorization });
    if (url.includes('/auth/v1/signup')) {
      w.minted += 1;
      const n = w.minted;
      await tick(10);
      return json(200, sessionFor(`new-${n}`, 3600));
    }
    if (url.includes('grant_type=refresh_token')) return refresh();
    if (url.includes('/auth/v1/logout')) return new Response(null, { status: 204 });
    return api ? api(url, init) : json(200, {});
  };
  const quiet = { ...console, warn() {}, error() {} };
  const mod = loadTsModule('frontend/src/services/supabaseClient.ts', {
    '@supabase/supabase-js': {
      createClient: (u, k, o) => {
        const c = createClient(URL_, 'anon', {
          ...o, auth: { ...o.auth, autoRefreshToken: false },
          global: { ...o.global, fetch: o.global?.fetch ?? net },
        });
        w.clients.push(c);
        return c;
      },
    },
    '@react-native-async-storage/async-storage': { __esModule: true, default: AsyncStorage },
    'expo-secure-store': SecureStore,
    './authIdentity': loadTsModule('frontend/src/services/authIdentity.ts'),
    './requestRetry': loadTsModule('frontend/src/services/requestRetry.ts'),
  }, { fetch: net, __DEV__: false, console: quiet });
  const boot = loadTsModule('frontend/src/services/authBootstrap.ts');
  const users = [];
  const unavailable = [];
  const start = (over = {}) => boot.startAuthBootstrap({
    resolveIdentity: mod.resolveIdentity,
    mintIdentity: mod.mintIdentity,
    onAuthChange: (cb) => mod.supabase.auth.onAuthStateChange((e, s) => cb(e, s?.user?.id ?? null)).data.subscription.unsubscribe,
    onUser: (id) => users.push(id),
    onUnavailable: () => unavailable.push(1),
    retryDelaysMs: [10, 10, 10], ...over,
  });
  return { ...mod, w, users, unavailable, start };
}
const put = (map, session) => {
  const raw = JSON.stringify(session);
  const n = Math.ceil(raw.length / 1600);
  for (let i = 0; i < n; i++) map.set(`${KEY}__${i}`, raw.slice(i * 1600, (i + 1) * 1600));
  map.set(`${KEY}__chunks`, String(n));
  return map;
};
const offline = async () => { throw new TypeError('Network request failed'); };

test('T-001/T-003: first launch, bootstrap + warm-up + 3 requests mint exactly one identity', async () => {
  const x = world();
  const stop = x.start();
  x.warmUpBackendAndAuth();
  await Promise.all([x.authFetch('/a'), x.authFetch('/b'), x.authFetch('/c')]);
  await waitFor(() => x.users.length > 0, 'user');
  await tick(60);
  stop();
  assert.equal(x.w.minted, 1);
  assert.deepEqual([...new Set(x.users)], ['new-1']);
  const sent = x.w.requests.filter((r) => /\/[abc]$/.test(r.url));
  assert.equal(new Set(sent.map((r) => r.auth)).size, 1, 'every request used the same identity');
});

test('T-002 S2: expired token while offline keeps the stored identity everywhere', async () => {
  const x = world({ secure: put(new Map(), sessionFor('me', -100)), refresh: offline });
  const stop = x.start();
  await waitFor(() => x.users.length > 0, 'user', 12_000);
  await x.authFetch('/heartbeat', { timeoutMs: 500 }).catch(() => {});
  await tick(50);
  stop();
  assert.equal(x.w.minted, 0, 'no identity minted');
  assert.deepEqual([...new Set(x.users)], ['me']);
  assert.ok([...x.w.secure.keys()].some((k) => k.startsWith(KEY)), 'session still persisted');
});

for (const status of [429, 500]) {
  test(`T-002 S2: refresh answered ${status} does not destroy the identity`, async () => {
    const x = world({
      secure: put(new Map(), sessionFor('me', -100)),
      refresh: async () => json(status, { code: status, msg: 'try later' }),
    });
    const stop = x.start();
    await waitFor(() => x.users.length > 0, 'user', 12_000);
    stop();
    assert.equal(x.w.minted, 0);
    assert.deepEqual([...new Set(x.users)], ['me']);
  });
}

test('T-002: a definitively rejected refresh token mints exactly one replacement', async () => {
  const x = world({
    secure: put(new Map(), sessionFor('dead', -100)),
    refresh: async () => json(400, { code: 400, error_code: 'refresh_token_not_found', msg: 'Invalid Refresh Token' }),
  });
  const stop = x.start();
  await waitFor(() => x.users.includes('new-1'), 'replacement');
  await tick(50);
  stop();
  assert.equal(x.w.minted, 1);
});

test('T-002/T-004: keystore read error retries, then restores the same identity', async () => {
  const x = world({ secure: put(new Map(), sessionFor('me', 3600)) });
  let fails = 6;
  x.w.keystore = async (op) => { if (op === 'get' && fails-- > 0) throw new Error('keystore busy'); };
  const stop = x.start({ retryDelaysMs: [10, 10, 10, 10, 10, 10, 10, 10] });
  await waitFor(() => x.users.length > 0, 'user');
  await tick(30);
  stop();
  assert.equal(x.w.minted, 0);
  assert.deepEqual([...new Set(x.users)], ['me']);
});

test('T-002: getSession hanging past the budget reads the stored identity, never mints', async () => {
  const x = world({ secure: put(new Map(), sessionFor('me', 3600)) });
  x.supabase.auth.getSession = () => new Promise(() => {});
  const stop = x.start({ onAuthChange: () => () => {} });
  await waitFor(() => x.users.length > 0, 'user', 8_000);
  stop();
  assert.equal(x.w.minted, 0);
  assert.deepEqual(x.users, ['me']);
});

test('T-004: a write killed at any point leaves the old or the new session, never a mix', async () => {
  const big = (id, pad) => ({ ...sessionFor(id, 3600), pad: 'x'.repeat(pad) });
  for (const [a, b] of [[100, 5000], [5000, 100], [3000, 3000]]) {
    for (let killAt = 1; killAt < 16; killAt++) {
      const x = world();
      const storage = x.secureAuthStorage;
      const oldV = JSON.stringify(big('old', a));
      const newV = JSON.stringify(big('new', b));
      await storage.setItem(KEY, oldV);
      let ops = 0;
      x.w.keystore = async (op) => { if (op !== 'get' && ++ops >= killAt) throw new Error('killed'); };
      await storage.setItem(KEY, newV);
      x.w.keystore = null;
      const got = await world({ secure: x.w.secure }).secureAuthStorage.getItem(KEY);
      assert.ok(got === oldV || got === newV, `kill at op ${killAt} (${a}->${b}) => ${String(got).slice(0, 40)}`);
    }
  }
});

test('T-004: existing chunked installs and the legacy AsyncStorage copy still read', async () => {
  const s = { ...sessionFor('me', 3600), pad: 'y'.repeat(4000) };
  const chunked = world({ secure: put(new Map(), s) });
  assert.equal(await chunked.secureAuthStorage.getItem(KEY), JSON.stringify(s));
  const legacy = world({ legacy: new Map([[KEY, JSON.stringify(s)]]) });
  assert.equal(await legacy.secureAuthStorage.getItem(KEY), JSON.stringify(s));
  assert.equal(await legacy.secureAuthStorage.getItem(KEY), JSON.stringify(s), 'migrated copy');
  assert.equal(legacy.w.legacy.size, 0, 'plaintext copy removed after migration');
});

test('T-004: a failed migration keeps the only readable copy', async () => {
  const s = JSON.stringify(sessionFor('me', 3600));
  const x = world({ legacy: new Map([[KEY, s]]) });
  x.w.keystore = async (op) => { if (op === 'set') throw new Error('keystore full'); };
  assert.equal(await x.secureAuthStorage.getItem(KEY), s);
  assert.equal(x.w.legacy.get(KEY), s);
});

test('T-005: memoised token never survives an identity change', async () => {
  const x = world({ secure: put(new Map(), sessionFor('one', 3600)) });
  await x.authFetch('/x');
  const two = sessionFor('two', 3600);
  await x.supabase.auth._saveSession(two);
  await x.supabase.auth._notifyAllSubscribers('SIGNED_IN', two);
  await x.authFetch('/y');
  assert.equal(x.w.requests.at(-1).auth, `Bearer ${two.access_token}`);
});

test('T-006: backend 401 refreshes the same identity and replays once', async () => {
  let n = 0;
  const x = world({
    secure: put(new Map(), sessionFor('me', 3600)),
    refresh: async () => json(200, sessionFor('me', 7200)),
    api: async () => (++n === 1 ? json(401, {}) : json(200, { ok: 1 })),
  });
  const res = await x.authFetch('/api/sessions/create', { method: 'POST' });
  assert.equal(res.status, 200);
  assert.equal(n, 2);
  assert.equal(x.w.minted, 0);
});
