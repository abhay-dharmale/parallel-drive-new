// optimise/full-review regression tests. Each block maps to one
// finding in OPTIMISE-REPORT.md (IDs in the test names).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const ts = require(path.join(repoRoot, 'frontend/node_modules/typescript'));
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

function loadTsModule(relPath, stubs = {}) {
  const src = readSrc(relPath);
  const out = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', out)(mod, mod.exports, (name) => {
    if (name in stubs) return stubs[name];
    throw new Error(`unstubbed import ${name} in ${relPath}`);
  });
  return mod.exports;
}

test('H1 async route safety: thrown and rejected handlers reach next(err)', async () => {
  const { catchAsync, withAsyncErrors, errorStatus, bodyString } = loadTsModule(
    'backend/src/lib/asyncRoutes.ts'
  );

  // Synchronous throw (the old create/join TypeError) is forwarded.
  let forwarded = null;
  catchAsync(() => {
    throw new TypeError('name.replace is not a function');
  })({}, {}, (err) => {
    forwarded = err;
  });
  assert.ok(forwarded instanceof TypeError);

  // Async rejection is forwarded instead of becoming unhandled.
  forwarded = null;
  catchAsync(async () => {
    throw new Error('upstream exploded');
  })({}, {}, (err) => {
    forwarded = err;
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(forwarded?.message, 'upstream exploded');

  // Router patching wraps request handlers but leaves error middleware.
  const registered = [];
  const fakeRouter = {
    post(p, ...handlers) {
      registered.push(...handlers);
      return this;
    },
  };
  withAsyncErrors(fakeRouter);
  const plain = async () => {};
  const errorMw = (err, req, res, next) => next(err);
  fakeRouter.post('/x', plain, errorMw);
  assert.notEqual(registered[0], plain, 'request handler is wrapped');
  assert.equal(registered[1], errorMw, 'arity-4 error middleware is untouched');

  assert.equal(errorStatus({ status: 400, type: 'entity.parse.failed' }), 400);
  assert.equal(errorStatus({ status: 413 }), 413);
  assert.equal(errorStatus(new Error('CORS blocked: https://evil.example')), 403);
  assert.equal(errorStatus(new Error('boom')), 500);
  assert.equal(errorStatus({ status: 503 }), 500);

  assert.equal(bodyString(123), '');
  assert.equal(bodyString(['a']), '');
  assert.equal(bodyString({ toString: () => 'x' }), '');
  assert.equal(bodyString('abcdef', 3), 'abc');
});

test('H1 wiring: every router is wrapped and create/join/decision coerce body fields', () => {
  for (const rel of [
    'backend/src/routes/sessions.ts',
    'backend/src/routes/youtubeMusic.ts',
    'backend/src/routes/revenuecatWebhook.ts',
  ]) {
    assert.ok(readSrc(rel).includes('const router = withAsyncErrors(Router());'), `${rel} wrapped`);
  }
  const sessions = readSrc('backend/src/routes/sessions.ts');
  assert.ok(sessions.includes('bodyString(joinBody?.code, 32)'));
  assert.ok(sessions.includes('bodyString(joinBody?.displayName, 200)'));
  assert.ok(sessions.includes('bodyString(decisionBody?.checkinId, 64)'));
  assert.ok(!sessions.includes(".displayName ?? '';"), 'no raw displayName reads remain');
  const app = readSrc('backend/src/app.ts');
  assert.ok(app.includes('const status = errorStatus(err);'), 'error handler maps 4xx');
});

test('H2 music-state metadata: bounded allowlist on write, identity kept for reconnect', () => {
  const { sanitizeSongMetadata, snapshotIdentity, parseMusicStateBody } = loadTsModule(
    'backend/src/lib/musicMetadata.ts'
  );
  const { sanitizePartnerSong } = loadTsModule('frontend/src/services/music/validation.ts');
  const safeUrl = (v) => (typeof v === 'string' && v.startsWith('https://') ? v : null);

  // Write side: unknown keys dropped, strings bounded, size capped.
  const huge = 'x'.repeat(900_000);
  const stored = sanitizeSongMetadata(
    { id: 'D7ZBw', source: 'audius', title: huge, junk: huge, nested: { a: huge }, audioUrl: 'http://10.0.0.1/a' },
    safeUrl
  );
  assert.equal(stored.junk, undefined);
  assert.equal(stored.nested, undefined);
  assert.equal(stored.audioUrl, undefined, 'non-https URL dropped');
  assert.equal(stored.title.length, 200);
  assert.ok(JSON.stringify(stored).length < 1_000, 'stored payload is bounded');
  assert.deepEqual(sanitizeSongMetadata([1, 2], safeUrl), {});
  assert.deepEqual(sanitizeSongMetadata('str', safeUrl), {});

  // Read side: a YouTube pick survives write → snapshot → client
  // validation. The old projection (title/artist/artworkUrl/...)
  // had no id, so the client rejected it every time.
  const picked = {
    id: 'dQw4w9WgXcQ',
    source: 'youtube',
    youtubeVideoId: 'dQw4w9WgXcQ',
    title: 'Song',
    artist: 'Artist',
    thumbnail: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
    duration: 212,
  };
  const row = sanitizeSongMetadata(picked, safeUrl);
  const oldProjection = { title: row.title, artist: row.artist, artworkUrl: null, durationMs: 0, streamUrl: null };
  assert.equal(sanitizePartnerSong(oldProjection), null, 'old snapshot shape was always rejected');
  const snapshot = { ...snapshotIdentity(row, picked.id, safeUrl), title: row.title, artist: row.artist };
  const restored = sanitizePartnerSong(snapshot);
  assert.ok(restored, 'new snapshot shape is accepted');
  assert.equal(restored.id, 'dQw4w9WgXcQ');
  assert.equal(restored.source, 'youtube');
  assert.equal(restored.youtubeVideoId, 'dQw4w9WgXcQ');

  // Legacy rows without a stored id fall back to the row's song_id.
  assert.equal(snapshotIdentity({ title: 't' }, 'D7ZBw', safeUrl).id, 'D7ZBw');

  // Scalars are type-checked (non-finite position used to reach the RPC).
  assert.equal(parseMusicStateBody({ eventId: 'e', songId: 's', positionMs: 'abc' }).ok, false);
  assert.equal(parseMusicStateBody({ eventId: {}, songId: 's' }).ok, false);
  assert.equal(parseMusicStateBody({ eventId: 'e', songId: 's', startAtServerMs: 'soon' }).ok, false);
  const ok = parseMusicStateBody({ eventId: 'e', songId: 's', positionMs: 1234.6, isPlaying: true, revision: 3 });
  assert.equal(ok.ok, true);
  assert.equal(ok.positionMs, 1235);
  assert.equal(ok.expectedRevision, 3);
  assert.equal(ok.startAtServerMs, null);
});

test('H2 wiring: music-state route persists the allowlist, not the raw body', () => {
  const sessions = readSrc('backend/src/routes/sessions.ts');
  assert.ok(sessions.includes('p_song_metadata: songMetadata,'));
  assert.ok(!sessions.includes('body.songMetadata || {}'));
  assert.ok(sessions.includes('...snapshotIdentity(metadata, row.song_id, safeMediaUrl),'));
  assert.ok(sessions.includes('...snapshotIdentity(metadata, cached.songId, safeMediaUrl),'));
});

test('H3 identity: transient auth failures never mint a new anonymous user', async () => {
  const { isDefinitiveAuthFailure, mayMintIdentity, withTimeout } = loadTsModule(
    'frontend/src/services/authIdentity.ts'
  );
  // Transport failures (offline, captive portal, timeout, 5xx, 429) keep the identity.
  assert.equal(isDefinitiveAuthFailure({ name: 'AuthRetryableFetchError', status: 0 }), false);
  assert.equal(isDefinitiveAuthFailure({ name: 'AuthRetryableFetchError', status: 400 }), false);
  assert.equal(isDefinitiveAuthFailure({ name: 'AuthApiError', status: 503 }), false);
  assert.equal(isDefinitiveAuthFailure({ name: 'AuthApiError', status: 429 }), false);
  assert.equal(isDefinitiveAuthFailure({ name: 'AuthUnknownError' }), false);
  assert.equal(isDefinitiveAuthFailure(null), false);
  // A rejected refresh token is unrecoverable.
  assert.equal(isDefinitiveAuthFailure({ name: 'AuthApiError', status: 400, code: 'refresh_token_not_found' }), true);
  assert.equal(isDefinitiveAuthFailure({ name: 'AuthApiError', status: 401 }), true);
  assert.equal(isDefinitiveAuthFailure({ name: 'AuthSessionMissingError', status: 400 }), true);

  assert.equal(mayMintIdentity({ kind: 'transient' }), false);
  assert.equal(mayMintIdentity({ kind: 'token', token: 't' }), false);
  assert.equal(mayMintIdentity({ kind: 'no_session' }), true);
  assert.equal(mayMintIdentity({ kind: 'identity_lost' }), true);

  assert.equal(await withTimeout(new Promise(() => {}), 10, 'fallback'), 'fallback');
  assert.equal(await withTimeout(Promise.reject(new Error('x')), 50, 'fallback'), 'fallback');
  assert.equal(await withTimeout(Promise.resolve('v'), 50, 'fallback'), 'v');
});

test('H3 wiring: authFetch refreshes before re-identifying; no unconditional anon sign-in', () => {
  const supa = readSrc('frontend/src/services/supabaseClient.ts');
  // The only signInAnonymously call left in the module is the gated minter.
  assert.equal(supa.split('signInAnonymously()').length - 1, 1);
  assert.ok(supa.includes('async function mintAnonymousIdentity('));
  assert.ok(supa.includes("if (!token && mayMintIdentity(resolution))"));
  assert.ok(supa.includes("} else if (refreshRes && isDefinitiveAuthFailure(refreshRes.error)) {"));
  assert.ok(!supa.includes('await supabase.auth.signOut();'), 'no global sign-out on 401');
  assert.ok(supa.includes("if (result === 'timeout') return { kind: 'transient' };"), 'storage stall is transient');
});

test('H4 backend upstream budgets: DB fetch aborts, cache calls time out as misses', async () => {
  const { fetchWithTimeout, raceTimeout, DB_CALL_TIMEOUT_MS, CACHE_CALL_TIMEOUT_MS } = loadTsModule(
    'backend/src/lib/timeouts.ts'
  );
  assert.ok(DB_CALL_TIMEOUT_MS < 8_000, 'DB budget sits under the client heartbeat budget (8s)');
  assert.ok(CACHE_CALL_TIMEOUT_MS <= 1_500);

  // A stalled upstream is aborted at the budget.
  const hanging = (_input, init) =>
    new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
  const t0 = Date.now();
  await assert.rejects(fetchWithTimeout(hanging, 30)('https://db.example'), /aborted/);
  assert.ok(Date.now() - t0 < 1_000);

  // A caller's own cancellation still propagates.
  const ctrl = new AbortController();
  const p = fetchWithTimeout(hanging, 5_000)('https://db.example', { signal: ctrl.signal });
  ctrl.abort();
  await assert.rejects(p, /aborted/);

  // Fast calls pass through untouched.
  const ok = await fetchWithTimeout(async () => 'response', 1_000)('https://db.example');
  assert.equal(ok, 'response');

  await assert.rejects(raceTimeout(new Promise(() => {}), 20, 'redis get'), /redis get timed out/);
  assert.equal(await raceTimeout(Promise.resolve(7), 20, 'x'), 7);
});

test('H4 wiring: Supabase client and every Redis op are bounded', () => {
  const client = readSrc('backend/src/services/supabaseClient.ts');
  assert.ok(client.includes('fetchWithTimeout(fetch, DB_CALL_TIMEOUT_MS)'));
  assert.ok(client.includes('persistSession: false'));
  const redis = readSrc('backend/src/services/redisService.ts');
  for (const op of ['redis get', 'redis set', 'redis eval', 'redis incrby', 'redis del']) {
    assert.ok(redis.includes(`'${op}'`), `${op} bounded`);
  }
  assert.equal(redis.split('await r.').length - 1, 0, 'no unbounded awaited redis call remains');
});

test('M1 auth middleware: auth-server outage is 503, only a rejected token is 401', () => {
  const { authFailureStatus } = loadTsModule('backend/src/lib/asyncRoutes.ts');
  assert.equal(authFailureStatus({ name: 'AuthRetryableFetchError', status: 0 }), 503);
  assert.equal(authFailureStatus({ name: 'AuthApiError', status: 502 }), 503);
  assert.equal(authFailureStatus({ name: 'AuthApiError', status: 401 }), 401);
  assert.equal(authFailureStatus({ name: 'AuthApiError', status: 403, code: 'bad_jwt' }), 401);
  const auth = readSrc('backend/src/middleware/auth.ts');
  assert.ok(auth.includes('authFailureStatus(error) === 503'));
  assert.ok(!auth.includes("res.status(500).json({ error: 'Auth verification failed' })"));
});

test('M2 clock sync: server processing no longer biases the offset (NTP four-stamp)', () => {
  const sync = loadTsModule('frontend/src/services/music/syncTiming.ts');
  const { clockSampleFromExchange, clockRefreshIntervalMs, clockSamplesNeeded, clockOffsetUsable } = sync;

  // True offset 0; 40ms each way; server spends `proc` ms on token
  // verification + membership query before stamping.
  const exchange = (proc) => ({ t0: 1_000, serverReceivedAtMs: 1_040, serverSentAtMs: 1_040 + proc, t3: 1_080 + proc });
  const errs = [];
  for (const proc of [60, 200, 320]) {
    const legacy = clockSampleFromExchange({ ...exchange(proc), serverReceivedAtMs: undefined });
    const ntp = clockSampleFromExchange(exchange(proc));
    assert.equal(ntp.offsetMs, 0, 'four-stamp offset is exact on a symmetric link');
    assert.equal(ntp.rttMs, 80, 'rtt is network-only');
    assert.equal(legacy.offsetMs, Math.round(proc / 2), 'legacy bias = half the processing time');
    errs.push(legacy.offsetMs);
  }
  // Two devices whose requests saw 60ms vs 320ms processing used to
  // disagree by 130ms on "server now" — almost half the 300ms skew target.
  assert.equal(errs[2] - errs[0], 130);

  // Malformed responses are rejected, not averaged in.
  assert.equal(clockSampleFromExchange({ t0: 10, t3: 5, serverSentAtMs: 7 }), null);
  assert.equal(clockSampleFromExchange({ t0: 0, t3: 5, serverSentAtMs: NaN }), null);
  // A receive stamp after the send stamp is ignored (legacy math).
  const odd = clockSampleFromExchange({ t0: 0, t3: 100, serverSentAtMs: 50, serverReceivedAtMs: 60 });
  assert.equal(odd.rttMs, 100);

  // Request rate: 3 req / 90s always → 3 on the first sync, then 1
  // every 90s with music loaded, 1 every 240s otherwise.
  assert.deepEqual(clockSamplesNeeded(0), { warmUp: true, measured: 2 });
  assert.deepEqual(clockSamplesNeeded(5), { warmUp: false, measured: 1 });
  assert.equal(clockRefreshIntervalMs(true), 90_000);
  assert.equal(clockRefreshIntervalMs(false), 240_000);
  // The idle cadence stays inside the 5-minute usability bound, so a
  // music start never has to block on a fresh sync.
  assert.ok(clockOffsetUsable(1, 1 + clockRefreshIntervalMs(false)));
  const perHourBefore = (3_600_000 / 90_000) * 3;
  const perHourIdleAfter = 3_600_000 / 240_000;
  const perHourMusicAfter = 3_600_000 / 90_000;
  assert.equal(perHourBefore, 120);
  assert.equal(perHourIdleAfter, 15);
  assert.equal(perHourMusicAfter, 40);
});

test('M2 wiring: /time stamps receipt before auth; client single-flights syncs', () => {
  const sessions = readSrc('backend/src/routes/sessions.ts');
  const timeRoute = sessions.slice(sessions.indexOf("'/:id/time'"), sessions.indexOf("'/:id/time'") + 400);
  assert.ok(timeRoute.indexOf('res.locals.receivedAt = Date.now()') < timeRoute.indexOf('requireAuth'));
  assert.ok(sessions.includes('serverReceivedAt: res.locals.receivedAt as number,'));
  const ctx = readSrc('frontend/src/context/AppContext.tsx');
  assert.ok(ctx.includes('if (clockSyncInFlightRef.current) return clockSyncInFlightRef.current;'));
  assert.ok(ctx.includes('clockRefreshIntervalMs(Boolean(musicRef.current.currentSong))'));
  assert.ok(ctx.includes('serverReceivedAtMs: data.serverReceivedAt,'));
});

test('M3 heartbeat: names ride embeds + one roster read, no users lookup', () => {
  const sessions = readSrc('backend/src/routes/sessions.ts');
  const start = sessions.indexOf("'/:id/heartbeat'");
  const block = sessions.slice(start, sessions.indexOf('// ─── POST /api/sessions/:id/decision'));
  assert.ok(block.includes('partner:users!sessions_partner_id_fkey(display_name)'));
  // Phase 1: presence is the roster; legacy partner* fields are
  // derived from it (first other member), names embedded in the
  // roster query — still no separate users lookup per heartbeat.
  assert.ok(block.includes('fetchRoster(session)'));
  assert.ok(block.includes('legacyPartnerFields(participants, userId, session.status)'));
  assert.ok(block.includes('touchParticipantLastSeen(session, userId, nowIso)'));
  assert.ok(!block.includes(".from('users')"), 'no separate users lookup per heartbeat');
  // Legacy sessions-row last-seen update kept for old clients (1).
  assert.equal(block.split("supabase.from('sessions').update(legacyUpdate)").length - 1, 1);
});

test('M4 offline queue: a vibe whose flush send fails is requeued, still TTL-bounded', () => {
  const { OfflineQueue } = loadTsModule('frontend/src/services/networkResilience.ts');
  const q = new OfflineQueue(8, 60_000);
  q.enqueue('vibe:🔥:', { n: 1 }, 1_000);
  const [item] = q.drain(5_000);
  assert.equal(q.size, 0);
  q.requeue(item, 6_000);
  assert.equal(q.size, 1, 'failed send is kept');
  const again = q.drain(10_000);
  assert.equal(again[0].enqueuedAtMs, 1_000, 'original timestamp kept, so TTL is not reset');
  q.requeue(again[0], 62_000);
  assert.equal(q.size, 0, 'expired items are not requeued');

  // A newer item with the same key wins over a failed older one.
  q.enqueue('msg:hi', { n: 2 }, 70_000);
  q.requeue({ key: 'msg:hi', payload: { n: 1 }, enqueuedAtMs: 65_000 }, 71_000);
  const drained = q.drain(72_000);
  assert.equal(drained.length, 1);
  assert.equal(drained[0].payload.n, 2);

  const ctx = readSrc('frontend/src/context/AppContext.tsx');
  assert.ok(ctx.includes("if (result !== 'ok') requeue(item);"));
  assert.ok(ctx.includes('if (generation === queuedBroadcastsGeneration) queuedBroadcasts.requeue(item, Date.now());'),
    'a session-end clear cannot be undone by a late requeue');
  assert.ok(ctx.includes('queuedBroadcastsGeneration += 1;'));
});

test('M5 touch targets: no Pressable/Touchable with a <44dp static style lacks hitSlop', () => {
  const dirs = ['frontend/src/components', 'frontend/src/screens'];
  const offenders = [];
  for (const dir of dirs) {
    for (const file of fs.readdirSync(path.join(repoRoot, dir))) {
      if (!file.endsWith('.tsx') || file.startsWith('VisualReview')) continue;
      const src = readSrc(`${dir}/${file}`);
      const styles = {};
      for (const m of src.matchAll(/\n\s+(\w+): \{([^{}]*)\}/g)) {
        const w = /\bwidth: (\d+)/.exec(m[2]);
        const h = /\bheight: (\d+)/.exec(m[2]);
        const mh = /minHeight: (\d+)/.exec(m[2]);
        styles[m[1]] = { w: w && +w[1], h: h && +h[1], mh: mh && +mh[1] };
      }
      for (const m of src.matchAll(/<(Pressable|TouchableOpacity|TouchableHighlight)\b([^>]*?)>/gs)) {
        if (m[2].includes('hitSlop')) continue;
        for (const [, name] of m[2].matchAll(/styles\.(\w+)/g)) {
          const st = styles[name];
          if (!st) continue;
          const small = [st.w, st.h].some((v) => v != null && v < 44);
          if (small && !(st.mh && st.mh >= 44)) offenders.push(`${file}: styles.${name}`);
        }
      }
    }
  }
  assert.deepEqual(offenders, []);
});

test('M6 partner vibes/messages: non-string or oversized fields cannot crash the receiver', () => {
  const { sanitizePartnerVibe } = loadTsModule('frontend/src/services/music/validation.ts');
  assert.equal(sanitizePartnerVibe(null, 'vibeEmoji'), null);
  assert.equal(sanitizePartnerVibe({ message: { $$typeof: 'x' }, vibeEmoji: 42 }, 'vibeEmoji'), null,
    'object message / numeric emoji dropped (used to reach <Text>)');
  const long = sanitizePartnerVibe({ message: 'a'.repeat(50_000), userName: 'n'.repeat(500), vibeEmoji: '🔥' }, 'vibeEmoji');
  assert.equal(long.message.length, 120);
  assert.equal(long.userName.length, 30);
  assert.equal(long.emoji, '🔥');
  assert.equal(sanitizePartnerVibe({ message: 'hi\u0000there', userName: 7 }, 'emoji').message, 'hi there');
  assert.equal(sanitizePartnerVibe({ message: 'hi' }, 'emoji').userName, 'Driver');

  const ctx = readSrc('frontend/src/context/AppContext.tsx');
  assert.ok(ctx.includes("const vibe = sanitizePartnerVibe(payload, 'vibeEmoji');"));
  assert.ok(ctx.includes("const note = sanitizePartnerVibe(payload, 'emoji');"));
  assert.ok(!ctx.includes('const { vibeEmoji, userName, message, sourceUserId } = payload as'));
});
