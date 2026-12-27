// Hardening pass, Phase 3: sync, heartbeat and resume
// (S9/T-066, T-067, T-068, T-079, S29/T-063, T-064, T-065, T-082, T-083, T-085).
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadGraph, loadTsModule, readSrc, deferred, tick } = require('./helpers/harness');

const settle = async () => { for (let i = 0; i < 6; i++) await tick(); };

/** Manual clock and timers shared by a module under test. */
function clock(start = 1_800_000_000_000) {
  let now = start;
  let id = 0;
  const timers = new Map();
  class FakeDate extends Date {
    constructor(...a) { super(...(a.length ? a : [now])); }
    static now() { return now; }
  }
  return {
    globals: {
      Date: FakeDate,
      setTimeout: (fn, ms) => { timers.set(++id, { fn, at: now + ms }); return id; },
      clearTimeout: (t) => { timers.delete(t); },
    },
    get now() { return now; },
    get pending() { return [...timers.values()].map((t) => t.at - now); },
    /** Time passes while the app is frozen: no timer fires. */
    freeze(ms) { now += ms; },
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]);
        now = Math.max(now, next[1].at);
        next[1].fn();
        await settle();
      }
      now = end;
      await settle();
    },
  };
}

function outbox(max = 16, ttl = 600_000) {
  const c = clock();
  const queue = loadTsModule('frontend/src/services/networkResilience.ts', {}, c.globals);
  const { BroadcastOutbox } = loadTsModule('frontend/src/services/broadcastOutbox.ts', { './networkResilience': queue }, c.globals);
  return { c, box: new BroadcastOutbox(max, ttl, 3_000) };
}
const good = () => { const got = []; return { got, send: async (m) => { got.push(m.payload.n ?? m.event); return 'ok'; } }; };
const hung = () => ({ send: () => new Promise(() => {}) });

test('T-066 S9: a flush into a dead socket loses nothing; reconnect delivers once', async () => {
  const { c, box } = outbox();
  const first = box.send(hung(), 'destination_set', { n: 1 }, 'dest');
  await c.advance(3_000);
  assert.equal(await first, 'queued');
  const dead = box.flush(hung());
  await c.advance(3_000);
  await dead;
  assert.equal(box.size, 1);
  const ch = good();
  await Promise.all([box.flush(ch), box.flush(ch)]);
  assert.deepEqual(ch.got, [1], 'two flushes at once send it once');
  assert.equal(box.size, 0);
});

test('T-066: errors and refusals queue; success does not', async () => {
  const { box } = outbox();
  assert.equal(await box.send({ send: async () => 'error' }, 'e', {}, 'a'), 'queued');
  assert.equal(await box.send({ send: async () => { throw new Error('x'); } }, 'e', {}, 'b'), 'queued');
  assert.equal(await box.send(good(), 'e', {}, 'c'), 'sent');
  assert.equal(box.size, 2);
});

test('T-066: an older intent never follows a newer one', async () => {
  const { c, box } = outbox();
  const started = box.send(hung(), 'navigation_started', { n: 1 }, 'nav');
  assert.equal(await box.send(good(), 'navigation_stopped', { n: 2 }, 'nav'), 'sent');
  await c.advance(3_000);
  assert.equal(await started, 'dropped');
  assert.equal(box.size, 0);
});

test('T-079/T-067: nothing from an ended drive reaches the next one', async () => {
  const { c, box } = outbox();
  const pending = box.send(hung(), 'e', { n: 1 }, 'a');
  await box.send({ send: async () => 'error' }, 'e', { n: 2 }, 'b');
  const flushing = box.flush(hung());
  box.clear();
  await c.advance(3_000);
  await Promise.all([pending, flushing]);
  const ch = good();
  await box.flush(ch);
  assert.deepEqual(ch.got, []);
});

test('T-067/T-068: lateness counts from the tap, and the queue is bounded', async () => {
  const { c, box } = outbox(8, 60_000);
  const late = box.send(hung(), 'vibe', { n: 0 }, 'k0');
  await c.advance(3_000);
  await late;
  await c.advance(57_001);
  const ch = good();
  await box.flush(ch);
  assert.deepEqual(ch.got, [], 'no buzz a minute later');
  for (let i = 1; i <= 12; i++) await box.send({ send: async () => 'error' }, 'vibe', { n: i }, `k${i}`);
  await box.flush(ch);
  assert.deepEqual(ch.got, [5, 6, 7, 8, 9, 10, 11, 12]);
});

function heartbeat() {
  const c = clock();
  const recovery = loadTsModule('frontend/src/services/syncRecovery.ts');
  const { createHeartbeatLoop } = loadTsModule('frontend/src/services/heartbeatLoop.ts', { './syncRecovery': recovery }, c.globals);
  const w = { c, beats: [], log: [], current: true, failures: 0 };
  w.loop = createHeartbeatLoop({
    beat: () => { const d = deferred(); w.beats.push(d); return d.promise; },
    isCurrent: () => w.current,
    delayMs: () => 20_000,
    onHealthy: () => { w.failures = 0; w.log.push('healthy'); },
    onFailure: () => { w.failures += 1; w.log.push('failure'); },
    onGone: () => { w.log.push('gone'); },
    onAnswer: (d) => { w.log.push(`answer:${d.status}`); },
  });
  return w;
}
const answer = (status, body) => ({ ok: status < 300, status, json: async () => { if (body === undefined) throw new SyntaxError('html'); return body; } });

test('T-064: an old drive\'s late answer never touches the new drive', async () => {
  for (const late of [answer(404), answer(410), answer(500), answer(200, { status: 'ended' })]) {
    const w = heartbeat();
    w.loop.start(0);
    await w.c.advance(0);
    w.current = false; // another drive is live now
    w.beats[0].resolve(late);
    await settle();
    await w.c.advance(120_000);
    assert.deepEqual(w.log, []);
    assert.equal(w.beats.length, 1, 'and the old loop is over');
  }
});

test('T-064: a drive switch while the answer is being read is caught too', async () => {
  const w = heartbeat();
  w.loop.start(0);
  await w.c.advance(0);
  const body = deferred();
  w.beats[0].resolve({ ok: true, status: 200, json: () => body.promise });
  await settle();
  w.current = false;
  body.resolve({ status: 'ended' });
  await settle();
  assert.deepEqual(w.log, []);
});

test('T-065: gone, failing, malformed and healthy answers', async () => {
  const w = heartbeat();
  w.loop.start(0);
  await w.c.advance(0);
  const next = async (r) => { w.beats.at(-1).resolve(r); await settle(); await w.c.advance(20_000); };
  await next(answer(503));
  await next(answer(200)); // login page of a hotel wifi
  await next(answer(200, null));
  assert.equal(w.failures, 3, 'none of these is a heartbeat');
  await next(answer(200, { status: 'active' }));
  assert.equal(w.failures, 0);
  w.beats.at(-1).resolve(answer(410));
  await settle();
  await w.c.advance(120_000);
  assert.equal(w.log.at(-1), 'gone');
  assert.equal(w.beats.length, 5, 'stopped');
});

test('T-063 S29: one request at a time, but a frozen one is replaced', async () => {
  const w = heartbeat();
  w.loop.start(0);
  await w.c.advance(0);
  w.loop.kick();
  await settle();
  assert.equal(w.beats.length, 1, 'a fresh request is not doubled');
  w.c.freeze(46_000);
  w.loop.kick();
  await settle();
  assert.equal(w.beats.length, 2, 'back after 46 s frozen: asks again at once');
  w.beats[1].resolve(answer(200, { status: 'active' }));
  await settle();
  w.beats[0].resolve(answer(404));
  await settle();
  assert.deepEqual(w.log, ['healthy', 'answer:active'], 'the frozen answer is ignored');
  assert.deepEqual(w.c.pending, [20_000], 'one schedule remains');
});

const { retireStoredDrive } = loadTsModule('frontend/src/services/storedDrive.ts');
const retire = async (live, over = {}) => {
  const log = [];
  await retireStoredDrive('old', {
    liveSessionId: () => live,
    stopSharing: async () => { await tick(); log.push('stop'); },
    clearStored: async (id) => { log.push(`clear:${id}`); },
    ...over,
  });
  return log;
};

test('T-083: a drive that cannot be restored stops sharing, then is forgotten', async () => {
  assert.deepEqual(await retire(null), ['stop', 'clear:old']);
  assert.deepEqual(await retire('old'), ['stop', 'clear:old']);
  assert.deepEqual(await retire('new'), ['clear:old'], 'a drive started meanwhile keeps sharing');
  assert.deepEqual(await retire(null, { stopSharing: async () => { throw new Error('x'); } }), ['clear:old']);
  const src = readSrc('frontend/src/context/AppContext.tsx');
  const body = src.slice(src.indexOf('const runSessionRecovery'), src.indexOf('const hasAttemptedRecoveryRef'));
  assert.equal(body.match(/await retire\(stored\.sessionId\)/g).length, 6, 'every dead end');
  assert.equal(body.match(/clearActiveSession\(/g), null, 'no other way out');
});

function storage() {
  const c = clock();
  const kv = new Map();
  const mod = loadGraph('frontend/src/services/sessionStorage.ts', {
    pkgRoot: 'frontend', globals: c.globals,
    stubs: { '@react-native-async-storage/async-storage': { __esModule: true, default: {
      getItem: async (k) => kv.get(k) ?? null, setItem: async (k, v) => { kv.set(k, v); }, removeItem: async (k) => { kv.delete(k); },
    } } },
  });
  return { kv, ...mod };
}

test('T-082/T-085: end and leave markers survive only while they mean something', async () => {
  const T = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const s = storage();
  for (const [parse, at] of [[s.parsePendingEnd, 'endedAt'], [s.parsePendingLeave, 'leftAt']]) {
    const m = (ms, id = 'a') => JSON.stringify({ sessionId: id, [at]: iso(ms) });
    assert.equal(parse(m(T), T).sessionId, 'a');
    assert.equal(parse(m(T - 24 * 3600_000 - 1), T), null, 'older than a day');
    assert.equal(parse(m(T + 6 * 60_000), T), null, 'from the future');
    for (const bad of [null, '', '{', 'null', '[]', '{}', m(T, ''), JSON.stringify({ sessionId: 'a', [at]: 'x' })]) {
      assert.equal(parse(bad, T), null, String(bad));
    }
  }
  await s.markPendingEnd({ sessionId: 'a', endedAt: iso(T) });
  await s.markPendingLeave({ sessionId: 'b', leftAt: iso(T) });
  await s.clearPendingEnd('other');
  assert.ok(s.kv.has(s.PENDING_END_STORAGE_KEY), 'another drive cannot clear it');
  await s.clearPendingEnd('a');
  assert.equal(s.kv.has(s.PENDING_END_STORAGE_KEY), false);
  assert.ok(s.kv.has(s.PENDING_LEAVE_STORAGE_KEY), 'markers are independent');
});

test('T-082: which stored drive a scoped clear may remove', () => {
  const s = storage();
  assert.equal(s.shouldClearStoredSession(JSON.stringify({ sessionId: 'a' }), 'a'), true);
  assert.equal(s.shouldClearStoredSession(JSON.stringify({ sessionId: 'new' }), 'a'), false);
  assert.equal(s.shouldClearStoredSession('{bad', 'a'), true);
});
