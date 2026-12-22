// Post-PR #45 hardening: auth time budget, unified authFetch retries,
// shared transient-failure copy, vibe sound categories, end-drive
// cleanup ordering.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const ts = require(path.join(repoRoot, 'frontend/node_modules/typescript'));
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8').replace(/\r\n/g, '\n');

function loadTsModule(relPath, stubs = {}) {
  const out = ts.transpileModule(readSrc(relPath), {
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

const loadAuthVerify = () =>
  loadTsModule('backend/src/lib/authVerify.ts', {
    './asyncRoutes': loadTsModule('backend/src/lib/asyncRoutes.ts'),
    './timeouts': loadTsModule('backend/src/lib/timeouts.ts'),
  });

// ── B: backend auth verification budget ─────────────────────────────

test('B: worst-case auth verify answers inside the client request timeout', () => {
  const v = loadAuthVerify();
  const backoff = 250;
  // Two full attempts + backoff fit the total budget.
  assert.ok(v.AUTH_VERIFY_ATTEMPT_MS * 2 + backoff <= v.AUTH_VERIFY_TOTAL_MS);
  // Leave ≥3s of the client's 12s for network + a serverless cold start.
  assert.ok(v.AUTH_VERIFY_TOTAL_MS <= v.CLIENT_REQUEST_TIMEOUT_MS - 3_000);
  const { REQUEST_TIMEOUT_MS } = loadTsModule('frontend/src/services/requestRetry.ts');
  assert.equal(v.CLIENT_REQUEST_TIMEOUT_MS, REQUEST_TIMEOUT_MS);
});

test('B: a hung getUser is cut at the attempt cap and retried once', async () => {
  const v = loadAuthVerify();
  let calls = 0;
  const started = Date.now();
  await assert.rejects(
    v.verifyTokenWithRetry(
      () => {
        calls += 1;
        return new Promise(() => {}); // never settles
      },
      { attemptMs: 30, totalMs: 1_200, backoffMs: 5 }
    ),
    /timed out/
  );
  assert.equal(calls, 2);
  assert.ok(Date.now() - started < 1_000);
});

test('B: no retry when the remaining budget cannot fit a useful attempt', async () => {
  const v = loadAuthVerify();
  let clock = 0;
  let calls = 0;
  const err = { status: 503 };
  await assert.rejects(
    v.verifyTokenWithRetry(
      async () => {
        calls += 1;
        clock += 8_000; // first attempt ate most of the budget
        return { user: null, error: err };
      },
      { now: () => clock, sleepFn: async () => {} }
    ),
    (e) => e === err
  );
  assert.equal(calls, 1);
});

test('B: definitive 401 still never retried; success passes through', async () => {
  const v = loadAuthVerify();
  let calls = 0;
  const r = await v.verifyTokenWithRetry(async () => {
    calls += 1;
    return { user: null, error: { status: 401 } };
  }, { sleepFn: async () => {} });
  assert.equal(calls, 1);
  assert.equal(r.user, null);
  const ok = await v.verifyTokenWithRetry(async () => ({ user: { id: 'u' }, error: null }));
  assert.deepEqual(ok.user, { id: 'u' });
});

// ── B: authFetch retry policy ───────────────────────────────────────

test('B: 401 and 503 retries each happen at most once, in either order', () => {
  const r = loadTsModule('frontend/src/services/requestRetry.ts');
  const base = { code: null, refreshed: false, retriedUnavailable: false, isAuthPath: false };
  assert.equal(r.nextRetryAction({ ...base, status: 401 }), 'refresh_auth');
  // refresh → 503: the AUTH_UNAVAILABLE retry still runs
  assert.equal(
    r.nextRetryAction({ ...base, status: 503, code: 'AUTH_UNAVAILABLE', refreshed: true }),
    'retry_auth_unavailable'
  );
  // 503 retry → 401: the refresh still runs
  assert.equal(r.nextRetryAction({ ...base, status: 401, retriedUnavailable: true }), 'refresh_auth');
  // both spent → done
  assert.equal(
    r.nextRetryAction({ ...base, status: 503, code: 'AUTH_UNAVAILABLE', refreshed: true, retriedUnavailable: true }),
    'done'
  );
  assert.equal(r.nextRetryAction({ ...base, status: 401, refreshed: true }), 'done');
  // a non-auth 503 (route failure) is never blindly retried
  assert.equal(r.nextRetryAction({ ...base, status: 503, code: null }), 'done');
  // auth endpoints never loop on 401
  assert.equal(r.nextRetryAction({ ...base, status: 401, isAuthPath: true }), 'done');
});

test('B: retries fit one overall deadline (no more 22.4s worst case)', () => {
  const r = loadTsModule('frontend/src/services/requestRetry.ts');
  const deadline = r.requestDeadline(0, r.REQUEST_TIMEOUT_MS);
  assert.equal(deadline, r.REQUEST_TIMEOUT_MS + r.RETRY_EXTRA_BUDGET_MS);
  assert.ok(deadline <= 20_000);
  // first attempt timed out at 12s: retry gets the remainder, capped
  const t = r.retryTimeoutMs(deadline, 12_000, r.AUTH_UNAVAILABLE_BACKOFF_MS);
  assert.equal(t, deadline - 12_000 - r.AUTH_UNAVAILABLE_BACKOFF_MS);
  // fast 503 at 1s: retry is capped at the per-attempt ceiling
  assert.equal(r.retryTimeoutMs(deadline, 1_000), r.RETRY_ATTEMPT_TIMEOUT_MS);
  // almost no time left: skip
  assert.equal(r.retryTimeoutMs(deadline, deadline - 500), null);
});

test('B: authFetch uses the shared policy and throws the shared timeout copy', () => {
  const client = readSrc('frontend/src/services/supabaseClient.ts');
  assert.match(client, /nextRetryAction\(/);
  assert.match(client, /retryTimeoutMs\(deadline/);
  assert.match(client, /throw new Error\(TIMEOUT_MESSAGE\)/);
  assert.doesNotMatch(client, /setTimeout\(\(\) => retryController\.abort\(\), 10_000\)/);
  // Safety argument for retrying POST /create stays pinned.
  assert.match(client, /NO side effect happened/);
});

// ── B: user-facing copy ─────────────────────────────────────────────

test('B: timeout, 503 and AUTH_UNAVAILABLE all map to the calm retry copy', () => {
  const r = loadTsModule('frontend/src/services/requestRetry.ts');
  const want = 'Connecting to the server — please tap Start driving again.';
  assert.equal(r.transientFailureCopy({ message: r.TIMEOUT_MESSAGE }, 'Start driving'), want);
  assert.equal(r.transientFailureCopy({ status: 503 }, 'Start driving'), want);
  assert.equal(r.transientFailureCopy({ status: 502 }, 'Start driving'), want);
  assert.equal(r.transientFailureCopy({ code: 'AUTH_UNAVAILABLE', status: 503 }, 'Start driving'), want);
  assert.equal(r.transientFailureCopy({ message: 'Network request failed' }, 'Start driving'), want);
  assert.equal(
    r.transientFailureCopy({ status: 503 }, 'Join drive'),
    'Connecting to the server — please tap Join drive again.'
  );
  // Real, specific errors are left for the caller.
  assert.equal(r.transientFailureCopy({ status: 404 }, 'Join drive'), null);
  assert.equal(r.transientFailureCopy({ message: 'Server did not return a valid session ID' }, 'x'), null);
});

test('B: Destination and Join screens share the copy helper', () => {
  const dest = readSrc('frontend/src/screens/DestinationScreen.tsx');
  assert.match(dest, /transientFailureCopy\(/);
  assert.match(dest, /START_ACTION_LABEL = 'Start driving'/);
  assert.doesNotMatch(dest, /includes\('abort'\)/);
  const join = readSrc('frontend/src/screens/JoinScreen.tsx');
  assert.match(join, /transientFailureCopy\(/);
  assert.match(join, /JOIN_ACTION_LABEL = 'Join drive'/);
  assert.doesNotMatch(join, /Couldn't reach the server/);
  // A non-JSON gateway page must not crash into the generic catch.
  assert.match(join, /response\.json\(\)\.catch\(\(\) => \(\{\}\)\)/);
});

// ── C: vibe sound categories follow the shared vibe map ────────────

test('C: every emoji any surface sends maps to a real sound (never general)', () => {
  const v = loadTsModule('frontend/src/utils/vibes.ts');
  for (const [id, emoji] of Object.entries(v.VIBE_EMOJI)) {
    const cat = v.VIBE_SOUND_BY_EMOJI[emoji];
    assert.ok(cat && cat !== 'general', `${id} (${emoji}) has a sound`);
    assert.equal(cat, v.VIBE_SOUND_CATEGORY[id]);
  }
  assert.equal(v.VIBE_SOUND_BY_EMOJI[v.VIBE_EMOJI.foodStop], 'food');
  assert.equal(v.VIBE_SOUND_BY_EMOJI[v.VIBE_EMOJI.needBreak], 'food');
  assert.equal(v.VIBE_SOUND_BY_EMOJI[v.VIBE_EMOJI.break], 'food');
  // Legacy food emoji from older builds keeps its sound.
  assert.equal(v.VIBE_SOUND_BY_EMOJI['🍔'], 'food');
});

test('C: categorizeVibe reads the shared table, no hardcoded emoji', () => {
  const src = readSrc('frontend/src/services/soundService.ts');
  assert.match(src, /from '\.\.\/utils\/vibes'/);
  assert.match(src, /VIBE_SOUND_BY_EMOJI\[emoji\]/);
  assert.doesNotMatch(src, /emoji === '🍔'/);
  assert.match(src, /hasOwnProperty\.call\(VIBE_SOUND_BY_EMOJI, emoji\)/);
});

// ── D: end-drive background cleanup races ──────────────────────────

function loadLocationServiceWithFakeOs() {
  const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
  const os = { started: false, starts: 0, stops: 0, gate: null, stopEntered: null };
  let enteredResolve = () => {};
  os.armStopGate = () => {
    let release;
    os.gate = new Promise((r) => (release = r));
    os.stopEntered = new Promise((r) => (enteredResolve = r));
    return () => {
      os.gate = null;
      release();
    };
  };
  const waitFor = async (cond, label, ms = 2_000) => {
    const until = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > until) throw new Error(`timed out waiting for ${label}`);
      await tick(2);
    }
  };
  const Location = {
    Accuracy: { High: 4, BestForNavigation: 6 },
    ActivityType: { AutomotiveNavigation: 2 },
    getBackgroundPermissionsAsync: async () => ({ status: 'granted' }),
    requestBackgroundPermissionsAsync: async () => ({ status: 'granted' }),
    hasStartedLocationUpdatesAsync: async () => {
      os.hasStartedCalls = (os.hasStartedCalls ?? 0) + 1;
      await tick();
      return os.started;
    },
    startLocationUpdatesAsync: async () => {
      await tick();
      os.started = true;
      os.starts += 1;
    },
    stopLocationUpdatesAsync: async () => {
      // Slow native stop = the race window. Tests can hold it open.
      enteredResolve();
      if (os.gate) await os.gate;
      else await tick(15);
      os.started = false;
      os.stops += 1;
    },
    watchPositionAsync: async () => ({ remove() {} }),
    getCurrentPositionAsync: () => Promise.reject(new Error('no fix')),
  };
  const store = new Map();
  const AsyncStorage = {
    multiSet: async (pairs) => pairs.forEach(([k, v]) => store.set(k, v)),
    multiRemove: async (keys) => keys.forEach((k) => store.delete(k)),
    getItem: async (k) => store.get(k) ?? null,
    setItem: async (k, v) => store.set(k, v),
    removeItem: async (k) => store.delete(k),
  };
  const svc = loadTsModule('frontend/src/services/locationService.ts', {
    'expo-location': Location,
    'expo-task-manager': { defineTask() {} },
    '@react-native-async-storage/async-storage': { __esModule: true, default: AsyncStorage },
    '@supabase/supabase-js': {},
    './supabaseClient': { supabase: {} },
    './locationCadence': loadTsModule('frontend/src/services/locationCadence.ts'),
  });
  return { svc, os, tick, waitFor };
}

test('D: ending a drive then starting another keeps the new drive\'s background task', async () => {
  const { svc, os, tick, waitFor } = loadLocationServiceWithFakeOs();
  const channel = { send: async () => {} };
  svc.startLocationTracking('drive-A', 'u1', channel);
  await waitFor(() => os.started, 'drive A background task');

  // End Drive's stop is INSIDE the native stop (past its generation
  // check) when the user starts drive B from Home.
  const release = os.armStopGate();
  const endStop = svc.stopLocationTracking();
  await os.stopEntered;
  const checksBefore = os.hasStartedCalls;
  svc.startLocationTracking('drive-B', 'u1', channel);
  // Hold the native stop open until drive B has looked at the task
  // (unserialised code does so immediately) — or 200ms if it can't
  // (serialised code queues B behind the stop).
  await waitFor(() => os.hasStartedCalls > checksBefore, 'drive B check', 200).catch(() => {});
  await tick(10); // let that check resolve against the still-running task
  release();
  await endStop;
  await waitFor(() => os.starts === 2 || os.stops > 1, 'drive B background settle');
  assert.equal(os.started, true, 'drive B still has background sharing');
});

test('D: a superseded stop still waits for the task to be dead (F3 order)', async () => {
  const { svc, os, tick, waitFor } = loadLocationServiceWithFakeOs();
  svc.startLocationTracking('drive-A', 'u1', { send: async () => {} });
  await waitFor(() => os.started, 'drive A background task');
  const first = svc.stopLocationTracking();
  const second = svc.stopLocationTracking(); // CLEAR_SESSION racing the end chain
  await first;
  assert.equal(os.started, false, 'task dead before the end chain clears the session');
  await second;
  assert.equal(os.started, false);
});

function loadSessionStorage() {
  return loadTsModule('frontend/src/services/sessionStorage.ts', {
    '@react-native-async-storage/async-storage': { __esModule: true, default: {} },
    '../utils/partnerRoute': { parseJourneyIntent: () => null },
  });
}

test('D: scoped clear never wipes a newer drive\'s stored context', () => {
  const s = loadSessionStorage();
  const stored = (id) => JSON.stringify({ version: 1, sessionId: id, role: 'creator', userId: 'u' });
  assert.equal(s.shouldClearStoredSession(stored('A'), 'A'), true);
  assert.equal(s.shouldClearStoredSession(stored('B'), 'A'), false);
  assert.equal(s.shouldClearStoredSession(null, 'A'), true);
  assert.equal(s.shouldClearStoredSession('{bad json', 'A'), true);
});

test('D: pending-end marker parse, expiry and terminal statuses', () => {
  const s = loadSessionStorage();
  const now = Date.parse('2026-12-20T12:00:00Z');
  const raw = JSON.stringify({ sessionId: 'A', endedAt: '2026-12-20T11:59:00Z' });
  assert.deepEqual(s.parsePendingEnd(raw, now), { sessionId: 'A', endedAt: '2026-12-20T11:59:00Z' });
  const old = JSON.stringify({ sessionId: 'A', endedAt: '2026-12-18T11:59:00Z' });
  assert.equal(s.parsePendingEnd(old, now), null, 'expired marker dropped');
  assert.equal(s.parsePendingEnd('nope', now), null);
  assert.equal(s.parsePendingEnd(JSON.stringify({ sessionId: 5 }), now), null);
  for (const st of [200, 204, 403, 404, 410]) assert.equal(s.isTerminalEndStatus(st), true, String(st));
  for (const st of [401, 408, 429, 500, 503]) assert.equal(s.isTerminalEndStatus(st), false, String(st));
});

test('D: end chain marks pending end first, scoped clear, durable sender', () => {
  const src = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
  const start = src.indexOf('const handleConfirmEndDrive');
  const handler = src.slice(start, src.indexOf('}, [channel, appState.session?.id', start));
  const markIdx = handler.indexOf('markPendingEnd(');
  assert.ok(markIdx !== -1 && markIdx < handler.indexOf('void (async () => {'));
  assert.match(handler, /clearActiveSession\(endingSessionId\)/);
  assert.match(handler, /await pendingEndMarked;\s*\/\/[^\n]*\n\s*await sendSessionEnd\(endingSessionId\)/);
  assert.ok(handler.indexOf("dispatch({ type: 'CLEAR_SESSION' })") > markIdx);
});

test('D: launch recovery re-sends a pending end and never restores that drive', () => {
  const ctx = readSrc('frontend/src/context/AppContext.tsx');
  const rec = ctx.slice(ctx.indexOf('const runSessionRecovery'));
  const pendingIdx = rec.indexOf('const pendingEnd = await getPendingEnd()');
  assert.ok(pendingIdx !== -1);
  assert.match(rec, /if \(pendingEnd\) void sendSessionEnd\(pendingEnd\.sessionId\)/);
  const guardIdx = rec.indexOf('pendingEnd.sessionId === stored.sessionId');
  // Guard runs before the backend fetch that would restore the drive.
  assert.ok(guardIdx !== -1 && guardIdx < rec.indexOf('authFetch(`/api/sessions/${stored.sessionId}`)'));
  const send = readSrc('frontend/src/services/sessionEnd.ts');
  assert.match(send, /isTerminalEndStatus\(res\.status\)/);
  assert.match(send, /clearPendingEnd\(sessionId\)/);
});

test('D: future-dated pending-end marker is corrupt, not immortal', () => {
  const s = loadSessionStorage();
  const now = Date.parse('2026-12-20T12:00:00Z');
  const future = JSON.stringify({ sessionId: 'A', endedAt: '2027-12-20T12:00:00Z' });
  assert.equal(s.parsePendingEnd(future, now), null);
  const skew = JSON.stringify({ sessionId: 'A', endedAt: '2026-12-20T12:02:00Z' });
  assert.ok(s.parsePendingEnd(skew, now), 'small clock skew tolerated');
});

test('D: scoped clear scopes journey intent too', () => {
  const src = readSrc('frontend/src/services/sessionStorage.ts');
  assert.match(src, /shouldClearStoredSession\(rawJourney, expectedSessionId\)/);
});

test('B: first attempt capped by remaining deadline after token resolution', () => {
  const client = readSrc('frontend/src/services/supabaseClient.ts');
  assert.match(client, /Math\.min\(firstAttemptMs, deadline - Date\.now\(\)\)/);
});
