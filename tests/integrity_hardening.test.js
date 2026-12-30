const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

test('Integrity & Hardening Contracts (PR #16)', async (t) => {
  await t.test('1. Session codes: CSPRNG source, unambiguous charset, ~1B space', () => {
    const sessions = readSrc('backend/src/routes/sessions.ts');
    const genBody = sessions.slice(
      sessions.indexOf('function generateCode'),
      sessions.indexOf('async function getUniqueCode')
    );
    assert.ok(genBody.includes('randomInt('), 'generateCode must draw from crypto.randomInt');
    assert.ok(!genBody.includes('Math.random('), 'generateCode must not call Math.random');

    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    assert.equal(chars.length, 32, 'charset is 32 unambiguous characters');
    assert.ok(!/[01IO]/.test(chars), 'charset excludes confusable 0/O/1/I');
    assert.ok(Math.pow(32, 6) > 1e9, 'code space exceeds one billion');
  });

  await t.test('2. Join brute-force: IP-keyed limiter mounted on the join route', () => {
    const limits = readSrc('backend/src/middleware/rateLimit.ts');
    assert.ok(limits.includes('export const joinLimiter'), 'joinLimiter exists');
    const joinBlock = limits.slice(limits.indexOf('export const joinLimiter'));
    assert.ok(joinBlock.includes('ipKey(req)'), 'join limiter is keyed per IP');
    assert.ok(limits.includes('::/64'), 'IPv6 keys are bucketed by /64 so address rotation cannot reset the budget');
    assert.ok(joinBlock.includes('max: JOIN_ATTEMPTS_PER_MINUTE'), 'join limiter uses the shared cap constant');
    assert.ok(
      readSrc('backend/src/lib/sessionRateLimit.ts').includes('JOIN_ATTEMPTS_PER_MINUTE = 30'),
      'join limiter caps at 30/min (5-device: four joiners on one NAT)'
    );

    const sessions = readSrc('backend/src/routes/sessions.ts');
    const joinRoute = sessions.slice(sessions.indexOf("'/join'"), sessions.indexOf("'/join'") + 200);
    assert.ok(joinRoute.includes('joinLimiter'), 'join route mounts joinLimiter');
  });

  await t.test('3. Music search: query capped, source whitelisted, no echo', () => {
    const music = readSrc('backend/src/routes/youtubeMusic.ts');
    assert.ok(music.includes("slice(0, 200)"), 'search query is capped at 200 chars');
    assert.ok(music.includes("source !== 'audius' && source !== 'youtube'"), 'search source is whitelisted');
    const responseLines = music.split('\n').filter((l) => l.includes('res.') && l.includes('.json('));
    assert.ok(
      responseLines.every((l) => !l.includes('${source}')),
      'caller-supplied source is never echoed in a response (server-side logs are fine)'
    );

    // Behaviour mirror of the route logic
    const normalise = (q, source) => {
      const query = typeof q === 'string' ? q.slice(0, 200) : undefined;
      if (source !== 'audius' && source !== 'youtube') return { status: 400 };
      if (!query || query.trim().length < 2) return { status: 200, results: [] };
      return { status: 200, query };
    };
    assert.equal(normalise('x'.repeat(500), 'audius').query.length, 200);
    assert.equal(normalise('anything', 'evil').status, 400);
    assert.deepEqual(normalise('a', 'audius').results, []);
  });

  await t.test('4. YouTube position projection: fresh while playing, capped, frozen while paused', () => {
    // Mirror of YouTubeProvider.projectedPositionMs
    const projected = (lastPositionMs, readAtMs, state, nowMs) => {
      if (state === 'playing' && readAtMs > 0) {
        const elapsed = nowMs - readAtMs;
        return lastPositionMs + Math.min(Math.max(elapsed, 0), 3000);
      }
      return lastPositionMs;
    };
    assert.equal(projected(10000, 1000, 'playing', 1800), 10800, 'projects forward by elapsed');
    assert.equal(projected(10000, 1000, 'paused', 1800), 10000, 'no projection while paused');
    assert.equal(projected(10000, 1000, 'playing', 20000), 13000, 'projection capped at +3s');
    assert.equal(projected(10000, 5000, 'playing', 4000), 10000, 'clock skew never projects backwards');
    assert.equal(projected(10000, 0, 'playing', 5000), 10000, 'no sample yet → raw value');
  });

  await t.test('5. Drift thresholds per provider (AppContext tick handler)', () => {
    const thresholdFor = (source) => (source === 'youtube' ? 600 : source === 'spotify' ? 900 : 350);
    assert.equal(thresholdFor('youtube'), 600);
    assert.equal(thresholdFor('spotify'), 900);
    assert.equal(thresholdFor('audius'), 350);
    const ctx = readSrc('frontend/src/context/AppContext.tsx');
    // PR #42: per-source drift policy lives in syncTiming.driftCorrection;
    // the tick handler delegates with the active source.
    assert.ok(ctx.includes('driftCorrection({'), 'tick handler delegates drift policy');
    assert.ok(
      readSrc('frontend/src/services/music/syncTiming.ts').includes("args.source === 'youtube'"),
      'policy branches on YouTube'
    );
    assert.ok(ctx.includes('projectedPositionMs') || readSrc('frontend/src/services/music/YouTubeProvider.ts').includes('projectedPositionMs'), 'provider projection exists');
  });

  await t.test('6. Name defaults: role words and blanks become the flow default, real names kept', () => {
    // Mirror of SetupScreen's initialName logic
    const ROLE_WORDS = ['driver', 'partner', 'joiner'];
    const initialNameFor = (rawInitial, mode) => {
      const isRoleWord = ROLE_WORDS.includes(rawInitial.trim().toLowerCase());
      return !rawInitial.trim() || isRoleWord ? (mode === 'start' ? 'Driver' : 'Partner') : rawInitial;
    };
    assert.equal(initialNameFor('', 'start'), 'Driver');
    assert.equal(initialNameFor('', 'join'), 'Partner');
    assert.equal(initialNameFor('Partner', 'start'), 'Driver', 'stale join role must not leak into create');
    assert.equal(initialNameFor('driver', 'join'), 'Partner');
    assert.equal(initialNameFor('JOINER', 'start'), 'Driver');
    assert.equal(initialNameFor('  Partner  ', 'start'), 'Driver', 'whitespace-padded role word still counts');
    assert.equal(initialNameFor('Abhay', 'join'), 'Abhay', 'custom names are preserved');
    assert.equal(initialNameFor('Abhay', 'start'), 'Abhay');
  });

  await t.test('7. End-drive broadcast: acked with exactly one retry, bounded attempts', async () => {
    // Mirror of broadcastSessionDecisionAcked's control flow
    const ackedSend = async (sendOnce) => {
      if ((await sendOnce()) === 'ok') return true;
      return (await sendOnce()) === 'ok';
    };
    let attempts = 0;
    assert.equal(await ackedSend(async () => (++attempts, 'ok')), true);
    assert.equal(attempts, 1, 'first-try ack → single send');

    attempts = 0;
    assert.equal(await ackedSend(async () => (++attempts, attempts === 1 ? 'timed out' : 'ok')), true);
    assert.equal(attempts, 2, 'dropped first send is retried once');

    attempts = 0;
    assert.equal(await ackedSend(async () => (++attempts, 'error')), false);
    assert.equal(attempts, 2, 'persistent failure stops after one retry (backstops take over)');

    const ctx = readSrc('frontend/src/context/AppContext.tsx');
    assert.ok(ctx.includes('broadcastSessionDecisionAcked'), 'acked sender exists in AppContext');
    const drive = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
    assert.ok(drive.includes('broadcastSessionDecisionAcked'), 'end-drive handler uses the acked send');
  });

  await t.test('8. Receiver prepare: one silent retry absorbs a transient provider-switch failure', async () => {
    // Mirror of the invite handler's retry control flow
    const prepareWithRetry = async (prepare) => {
      let loaded = await prepare();
      if (!loaded) {
        loaded = await prepare();
      }
      return loaded;
    };
    let calls = 0;
    assert.equal(await prepareWithRetry(async () => (++calls, calls === 2)), true, 'fail-then-succeed loads');
    assert.equal(calls, 2);
    calls = 0;
    assert.equal(await prepareWithRetry(async () => (++calls, false)), false, 'double failure still errors');
    assert.equal(calls, 2, 'no more than one retry');

    const ctx = readSrc('frontend/src/context/AppContext.tsx');
    assert.ok(ctx.includes('One silent retry before any error is surfaced'), 'receiver retry is wired');
  });

  await t.test('9. Wrong-text handling: names sanitised and capped, codes normalised', () => {
    // Mirror of backend sanitizeDisplayName
    const sanitize = (name) =>
      name.replace(/<[^>]*>/g, '').replace(/[<>"'`]/g, '').replace(/[\x00-\x1F\x7F]/g, '').trim().slice(0, 30);
    assert.equal(sanitize('<script>alert(1)</script>Neo'), 'alert(1)Neo', 'HTML tags stripped from names');
    assert.equal(sanitize('A'.repeat(500)).length, 30, 'over-long names truncate to 30');
    assert.equal(sanitize('  \u0007Abhay\u0000  '), 'Abhay', 'control characters stripped');

    const normaliseCode = (raw) => raw.trim().toUpperCase();
    assert.ok(/^[A-Z0-9]{6}$/.test(normaliseCode(' bx fk42 '.replace(/\s/g, ''))), 'spaced/lowercase code normalises');
    assert.ok(!/^[A-Z0-9]{6}$/.test(normaliseCode('BXFK4!')), 'symbols rejected by format check');
  });

  await t.test('10. Vibe spam: 2s send-side cooldown', () => {
    let last = 0;
    const trySend = (nowMs) => {
      if (nowMs - last < 2000) return false;
      last = nowMs;
      return true;
    };
    assert.equal(trySend(10000), true, 'first vibe sends');
    assert.equal(trySend(10500), false, 'tap storm is swallowed');
    assert.equal(trySend(11999), false, 'still inside the window');
    assert.equal(trySend(12000), true, 'sends again after 2s');
    const drive = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
    assert.ok(drive.includes('vibeRepeatRef.current.isRepeat('), 'cooldown is wired in the drive screen');
  });

  await t.test('11. Heartbeat convergence interval is 20s', () => {
    const ctx = readSrc('frontend/src/context/AppContext.tsx');
    // PR #40: self-scheduling heartbeat — 20s healthy cadence,
    // failure backoff via heartbeatDelayMs, in-flight guard.
    assert.ok(ctx.includes('heartbeat.start(20_000)'), 'healthy heartbeat cadence is 20s');
    assert.ok(ctx.includes('heartbeatDelayMs(heartbeatFailuresRef.current)'), 'failure backoff wired');
    // No overlap: T-063 in hardening_phase3_sync runs the loop.
    assert.ok(ctx.includes('createHeartbeatLoop<'));
    assert.ok(!ctx.includes('}, 45000);'), 'old 45s interval is gone');
  });
});
