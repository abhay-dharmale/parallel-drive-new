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

const T = loadModule('frontend/src/services/music/youtubeTimeouts.ts');

test('cold cue budget covers the full ready window (v1.0.27 defect)', () => {
  const start = 1_000_000;
  // Cue issued at boot: whole 22s window, not the old fixed 8s.
  assert.equal(
    T.ytCueBudgetMs({ iframeReady: false, hasEverBeenReady: false, readyWindowStartedAtMs: start, nowMs: start }),
    22000
  );
  // Cue issued 10s into boot: remaining window.
  assert.equal(
    T.ytCueBudgetMs({ iframeReady: false, hasEverBeenReady: false, readyWindowStartedAtMs: start, nowMs: start + 10000 }),
    12000
  );
  // No window start recorded: full window.
  assert.equal(
    T.ytCueBudgetMs({ iframeReady: false, hasEverBeenReady: false, readyWindowStartedAtMs: null, nowMs: start }),
    22000
  );
  // Warm reload window is 12s; ready iframe keeps the fast 5s cue.
  assert.equal(T.ytReadyWindowMs(true), 12000);
  assert.equal(
    T.ytCueBudgetMs({ iframeReady: true, hasEverBeenReady: true, readyWindowStartedAtMs: null, nowMs: start }),
    5000
  );
});

test('budget invariant: cue <= ready window < prepare < attempt', () => {
  for (const cold of [true, false]) {
    const windowMs = T.ytReadyWindowMs(!cold);
    assert.ok(T.ytPrepareBudgetMs(cold) > windowMs, `prepare>window cold=${cold}`);
    assert.ok(T.ytAttemptBudgetMs(cold) > T.ytPrepareBudgetMs(cold), `attempt>prepare cold=${cold}`);
    assert.ok(
      T.attemptBudgetMs({ isYouTube: true, cold }) > windowMs + T.YT_CONFIRM_PLAY_MS,
      `attempt exceeds host+confirm cold=${cold}`
    );
  }
  assert.equal(T.attemptBudgetMs({ isYouTube: false, cold: true }), 12000);
});

test('pre-warm gate: youtube tab + valid id + not preview', () => {
  assert.equal(T.shouldPrewarmYouTube({ selectedSource: 'youtube', prewarmVideoId: 'dQw4w9WgXcQ', preview: false }), true);
  assert.equal(T.shouldPrewarmYouTube({ selectedSource: 'audius', prewarmVideoId: 'dQw4w9WgXcQ', preview: false }), false);
  assert.equal(T.shouldPrewarmYouTube({ selectedSource: 'youtube', prewarmVideoId: null, preview: false }), false);
  assert.equal(T.shouldPrewarmYouTube({ selectedSource: 'youtube', prewarmVideoId: 'dQw4w9WgXcQ', preview: true }), false);
});

test('retry exactly once, only on cold cue failure', () => {
  assert.equal(T.shouldRetryCue({ cued: false, coldAtStart: true, alreadyRetried: false }), true);
  assert.equal(T.shouldRetryCue({ cued: false, coldAtStart: true, alreadyRetried: true }), false);
  assert.equal(T.shouldRetryCue({ cued: false, coldAtStart: false, alreadyRetried: false }), false);
  assert.equal(T.shouldRetryCue({ cued: true, coldAtStart: true, alreadyRetried: false }), false);
});

test('wiring: host, provider and MusicTab all consume the shared budgets', () => {
  const host = readSrc('frontend/src/components/YouTubePlayerHost.tsx');
  assert.match(host, /ytCueBudgetMs\(/);
  assert.match(host, /ytReadyWindowMs\(/);
  assert.doesNotMatch(host, /isIframeReadyRef\.current \? 5000 : 8000/);
  assert.match(host, /prewarmVideoId/);
  assert.match(host, /isPrewarmOnlyRef/);

  const provider = readSrc('frontend/src/services/music/YouTubeProvider.ts');
  assert.match(provider, /shouldRetryCue\(/);
  assert.match(provider, /isColdStart\(\)/);
  assert.match(provider, /YT_CONFIRM_PLAY_MS/);

  const tab = readSrc('frontend/src/components/MusicTab.tsx');
  assert.match(tab, /attemptBudgetMs\(/);
  assert.match(tab, /shouldPrewarmYouTube\(/);
  assert.match(tab, /Starting player/);
  assert.match(tab, /Loading video/);
  assert.doesNotMatch(tab, /setTimeout\(\(\) => resolve\(\{ settled: false \}\), 12000\)/);
});
