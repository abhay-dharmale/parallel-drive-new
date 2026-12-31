const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');
const ts = require(path.join(repoRoot, 'frontend/node_modules/typescript'));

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

const sync = loadModule('frontend/src/services/music/syncTiming.ts');

test('music sync delay (device test 2026-12-27: ~2s apart)', async (t) => {
  await t.test('start lead: slow starters pre-fire, native barely', () => {
    assert.equal(sync.startLeadMs('native'), 60);
    assert.equal(sync.startLeadMs('connect'), 500);
    assert.equal(sync.startLeadMs('youtube'), 550);
    // Margin must cover delivery + the slowest lead, or the
    // receiver's pre-fire instant is past before the broadcast lands.
    assert.ok(sync.startMarginMs('native', 'youtube', 200, 0) > sync.startLeadMs('youtube') + 100);
    assert.ok(sync.startMarginMs('native', 'connect', 200, 0) > sync.startLeadMs('connect') + 100);
  });

  await t.test('scheduled fire delay + position', () => {
    const startAt = 100_000;
    // YouTube fires 550ms early; native 60ms early; same audible instant.
    assert.equal(sync.scheduledFireDelayMs(startAt, 99_000, 'youtube'), 450);
    assert.equal(sync.scheduledFireDelayMs(startAt, 99_000, 'native'), 940);
    assert.equal(sync.scheduledFireDelayMs(startAt, 100_500, 'youtube'), 0);
    // On-time fire commands the exact target position.
    assert.equal(sync.scheduledPlayPositionMs(30_000, startAt, startAt - 550, 'youtube'), 30_000);
    assert.equal(sync.scheduledPlayPositionMs(30_000, startAt, startAt - 60, 'native'), 30_000);
    // Genuinely late fire advances position by lateness beyond lead, capped.
    assert.equal(sync.scheduledPlayPositionMs(30_000, startAt, startAt + 400, 'youtube'), 30_950);
    assert.equal(sync.scheduledPlayPositionMs(0, startAt, startAt + 60_000, 'native'), 5000);
  });

  await t.test('seek lead aims ahead by seek latency', () => {
    assert.equal(sync.seekLeadMs('youtube'), 300);
    assert.equal(sync.seekLeadMs('spotify'), 400);
    assert.equal(sync.seekLeadMs('audius'), 30);
    assert.equal(sync.seekLeadMs(null), 30);
  });

  await t.test('settling drift converges hard, steady keeps bands', () => {
    // Native: >600ms seeks while settling (was nudge-only to 900).
    assert.equal(
      sync.driftCorrection({ source: 'audius', signedDriftMs: 700, settling: true }).kind,
      'seek'
    );
    assert.equal(sync.driftCorrection({ source: 'audius', signedDriftMs: 700 }).kind, 'nudge');
    // YouTube/Spotify tighter settling bands, jitter ignored there.
    assert.equal(
      sync.driftCorrection({ source: 'youtube', signedDriftMs: 300, settling: true, jitterMs: 900 }).kind,
      'seek'
    );
    assert.equal(
      sync.driftCorrection({ source: 'spotify', signedDriftMs: 400, settling: true }).kind,
      'seek'
    );
    assert.equal(sync.driftCorrection({ source: 'youtube', signedDriftMs: 300 }).kind, 'none');
    // Steady jitter widening capped at 900 (was 1500): 1s always seeks.
    assert.equal(
      sync.driftCorrection({ source: 'youtube', signedDriftMs: 1000, jitterMs: 5000 }).kind,
      'seek'
    );
    assert.equal(
      sync.driftCorrection({ source: 'spotify', signedDriftMs: 1000, jitterMs: 5000 }).kind,
      'seek'
    );
  });

  await t.test('native nudge converges in ~20s, still capped at 2%', () => {
    const big = sync.driftCorrection({ source: 'audius', signedDriftMs: 900 });
    assert.equal(big.kind, 'nudge');
    assert.ok(big.rate <= 1.02 && big.rate > 1.019, `max delta, got ${big.rate}`);
    const mid = sync.driftCorrection({ source: 'audius', signedDriftMs: 300 });
    assert.ok(mid.rate >= 1.014 && mid.rate <= 1.016, `300ms at ~1.5%, got ${mid.rate}`);
    const ahead = sync.driftCorrection({ source: 'audius', signedDriftMs: -300 });
    assert.ok(ahead.rate >= 0.984 && ahead.rate <= 0.986);
  });

  await t.test('clock estimator drops stale samples, jitter is recent-only', () => {
    const est = new sync.ClockOffsetEstimator();
    const t0 = 1_000_000;
    est.add({ rttMs: 40, offsetMs: 999, atMs: t0 }); // lucky but old
    est.add({ rttMs: 300, offsetMs: 10, atMs: t0 + 7 * 60_000 });
    assert.equal(est.offsetMs(), 10, 'stale min-RTT sample no longer wins');
    assert.equal(est.size, 1);
    // Jitter ignores an old spike outside the recent 4.
    const est2 = new sync.ClockOffsetEstimator();
    est2.add({ rttMs: 2000, offsetMs: 0, atMs: t0 });
    for (let i = 1; i <= 4; i++) {
      est2.add({ rttMs: 100 + i * 10, offsetMs: 0, atMs: t0 + i * 1000 });
    }
    assert.ok(est2.jitterMs() <= 30, `recent jitter only, got ${est2.jitterMs()}`);
  });

  await t.test('wiring: pre-fire, tick timing, seek lead, settling cadence', () => {
    const ctx = readSrc('frontend/src/context/AppContext.tsx');
    assert.ok(ctx.includes('scheduledFireDelayMs('), 'start/resume pre-fire wired');
    assert.ok(ctx.includes('scheduledPlayPositionMs('), 'fire position wired');
    assert.ok(ctx.includes('seekLeadMs(driftSource)'), 'seek-lead compensation wired');
    assert.ok(ctx.includes('settling,'), 'settling passed to drift policy');
    assert.ok(ctx.includes('positionServerTs'), 'tick stamped at read midpoint');
    assert.ok(ctx.includes('settlingTick ? 500'), '500ms settling tick cadence');
    const spotify = readSrc('frontend/src/services/music/SpotifyProvider.ts');
    assert.ok(spotify.includes('pollStartedAtMs'), 'Connect position anchored at poll midpoint');
    const yt = readSrc('frontend/src/services/music/YouTubeProvider.ts');
    assert.ok(yt.includes('readStartedAtMs'), 'YouTube position anchored at read midpoint');
    const tab = readSrc('frontend/src/components/MusicTab.tsx');
    assert.ok(tab.includes('resumeMarginMs('), 'resume margin sized to the players');
    assert.ok(sync.resumeMarginMs(false, null, 0) >= sync.startLeadMs('youtube') + 100, 'and covers the slowest lead');
  });
});
