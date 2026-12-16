const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');
const ts = require(path.join(repoRoot, 'frontend/node_modules/typescript'));

function loadModule(rel) {
  const src = readSrc(rel);
  const out = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const m = { exports: {} };
  new Function('module', 'exports', 'require', out)(m, m.exports, () => {
    throw new Error(`unstubbed import in ${rel}`);
  });
  return m.exports;
}

const SS = loadModule('frontend/src/utils/selectorStore.ts');
const DSF = loadModule('frontend/src/utils/driveScreenFormat.ts');

// ── Selector store ───────────────────────────────────────────────
test('store: notifies only on identity change, unsubscribe works', () => {
  const store = SS.createSelectorStore({ n: 0 });
  let calls = 0;
  const unsub = store.subscribe(() => { calls += 1; });
  store.setState(store.getState());
  assert.equal(calls, 0, 'same identity must not notify');
  store.setState({ n: 1 });
  assert.equal(calls, 1);
  unsub();
  store.setState({ n: 2 });
  assert.equal(calls, 1, 'unsubscribed listener must not fire');
  assert.equal(store.listenerCount(), 0);
});

test('shallowEqual: one-level Object.is semantics', () => {
  assert.ok(SS.shallowEqual({ a: 1, b: 'x' }, { a: 1, b: 'x' }));
  assert.ok(!SS.shallowEqual({ a: 1 }, { a: 2 }));
  assert.ok(!SS.shallowEqual({ a: 1 }, { a: 1, b: 2 }));
  assert.ok(!SS.shallowEqual(null, {}));
  const shared = { id: 1 };
  assert.ok(SS.shallowEqual({ s: shared }, { s: shared }));
  assert.ok(!SS.shallowEqual({ s: { id: 1 } }, { s: { id: 1 } }));
});

test('musicSliceEqual: position ticks are invisible, song change is not', () => {
  const base = {
    currentSong: { id: 'a' }, isPlaying: true, positionMs: 1000,
    durationMs: 200000, syncStatus: 'synced',
  };
  // 2x/sec position tick: same slice under equality -> no re-render.
  assert.ok(SS.musicSliceEqual(base, { ...base, positionMs: 1500 }));
  assert.ok(SS.musicSliceEqual(base, { ...base, durationMs: 201000 }));
  // Real changes still render immediately.
  assert.ok(!SS.musicSliceEqual(base, { ...base, isPlaying: false }));
  assert.ok(!SS.musicSliceEqual(base, { ...base, currentSong: { id: 'b' } }));
  assert.ok(!SS.musicSliceEqual(base, { ...base, syncStatus: 'syncing' }));
});

// ── Render-breach contracts ──────────────────────────────────────
test('MusicTab: narrow selectors, memoised, scrubber owns position', () => {
  const src = readSrc('frontend/src/components/MusicTab.tsx');
  assert.ok(!src.includes('useAppState()'), 'whole-state subscription retired');
  assert.ok(src.includes('musicSliceEqual'), 'music slice ignores position ticks');
  assert.ok(src.includes('LiveMusicScrubber'), 'position isolated in scrubber');
  assert.ok(
    src.includes('state.music.positionMs'),
    'only the scrubber subscribes to positionMs'
  );
  assert.equal(
    (src.match(/state\.music\.positionMs/g) || []).length, 1,
    'exactly one positionMs subscription in the tab'
  );
  assert.ok(src.includes('React.memo(MusicTabInner)'), 'parent renders cannot cascade in');
  assert.ok(
    !/Animated\.View[\s\S]{0,400}shuffleAnim/.test(src),
    'no Animated wrapper animating the whole FlatList (ghosting)'
  );
  assert.ok(!src.includes('transition={200}'), 'artwork crossfade ghost retired');
});

test('ActiveDriveScreen + hot children: no whole-state subscription', () => {
  for (const rel of [
    'frontend/src/screens/ActiveDriveScreen.tsx',
    'frontend/src/components/YouTubePlayerHost.tsx',
    'frontend/src/components/VibeBar.tsx',
  ]) {
    const src = readSrc(rel);
    assert.ok(!src.includes('useAppState()'), `${rel} must use selectors`);
    assert.ok(src.includes('useAppSelector'), `${rel} subscribes narrowly`);
  }
  const drive = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
  assert.ok(drive.includes('musicSliceEqual'), 'drive screen ignores position ticks');
});

test('waveform animates transform, not layout height', () => {
  const src = readSrc('frontend/src/components/WaveformSyncVisual.tsx');
  assert.ok(src.includes('scaleY'), 'scaleY transform animation');
  assert.ok(!/height: height\.value/.test(src), 'no per-frame layout animation');
});

test('dev render counter present and dev-only', () => {
  const src = readSrc('frontend/src/utils/renderCounter.ts');
  assert.ok(src.includes('__DEV__'), 'counter gated to dev builds');
  for (const rel of [
    'frontend/src/components/MusicTab.tsx',
    'frontend/src/screens/ActiveDriveScreen.tsx',
    'frontend/src/components/SongRow.tsx',
  ]) {
    assert.ok(readSrc(rel).includes('useRenderCounter'), `${rel} instrumented`);
  }
});

// ── Light-mode consistency ───────────────────────────────────────
test('sage/ghost buttons: dark unchanged, light readable', () => {
  const dark = DSF.sageWashButton(true);
  assert.equal(dark.color, '#FFFFFF', 'approved dark treatment untouched');
  assert.equal(dark.backgroundColor, 'rgba(154,167,155,0.22)');
  const light = DSF.sageWashButton(false);
  assert.notEqual(light.color, '#FFFFFF', 'white text on white card was the bug');
  const ghostLight = DSF.ghostButton(false);
  assert.notEqual(ghostLight.color, '#FFFFFF');
  assert.equal(DSF.ghostButton(true).color, '#FFFFFF');
});

test('drive screen buttons use themed variants, not static constants', () => {
  const src = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
  assert.ok(src.includes('sageWashButton(isDark)'));
  assert.ok(src.includes('ghostButton(isDark)'));
  assert.ok(!src.includes('SAGE_WASH_BUTTON'), 'static dark-only constant retired');
  assert.ok(!src.includes('GHOST_BUTTON'), 'static dark-only constant retired');
});

// Token audit: every hardcoded hex in themed drive/music components
// must be on this allowlist (brand, status, player-gradient and
// map-overlay colours that are intentionally mode-independent).
// A new hardcoded surface/text colour fails here until justified.
const HEX_ALLOWLIST = new Set([
  '#000000', // shadows / scrims
  '#FFFFFF', // text on brand/gradient surfaces
  '#0A1230', '#0A122A', '#0B1220', '#111E3D', '#183B7E', '#1B2E5C',
  '#204FB5', '#2B66E2', '#1D4ED8', // player gradient + ink
  '#EEF2FF', '#DBE7FF', '#BFE0FF', // text on gradient/dark chips
  '#1DB954', // Spotify brand
  '#F59E0B', '#EF4444', '#10B981', '#22C55E', '#5CE0A8', '#2DD4A7',
  '#60A5FA', // status / partner amber
  '#0F4D38', '#047857', '#064E3B', '#A7F3D0', '#D1FAE5', // moss/nav banner
  '#39423B', // artwork fallback
  '#6B7391', '#93A3C4', '#94A3B8', '#CBD5E1', // muted text (both modes legible)
  '#2A3448', '#F3F4F6', '#F5F1E4', '#FFF0B8', '#D9EAD3', // map style thumbs
]);

test('token audit: no unapproved hardcoded hex in themed components', () => {
  const files = [
    'frontend/src/screens/ActiveDriveScreen.tsx',
    'frontend/src/components/MusicTab.tsx',
    'frontend/src/components/SongRow.tsx',
    'frontend/src/components/VibeBar.tsx',
    'frontend/src/components/MapActionBar.tsx',
  ];
  const offenders = [];
  for (const rel of files) {
    const hexes = readSrc(rel).match(/#[0-9A-Fa-f]{6}/g) || [];
    for (const hex of hexes) {
      if (!HEX_ALLOWLIST.has(hex.toUpperCase())) offenders.push(`${rel}: ${hex}`);
    }
  }
  assert.deepEqual(offenders, [], `unapproved hardcoded colours:\n${offenders.join('\n')}`);
});
