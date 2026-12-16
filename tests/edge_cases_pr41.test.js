const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const ts = require(path.join(repoRoot, 'frontend/node_modules/typescript'));

function loadTsModule(relPath) {
  const fullPath = path.join(repoRoot, relPath);
  const src = fs.readFileSync(fullPath, 'utf8');
  const out = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', out)(mod, mod.exports, () => {
    throw new Error(`unstubbed import in ${relPath}`);
  });
  return mod.exports;
}

test('musicSliceEqual guards null/non-object inputs and mismatched keys', () => {
  const { musicSliceEqual } = loadTsModule('frontend/src/utils/selectorStore.ts');
  assert.equal(musicSliceEqual(null, null), true);
  assert.equal(musicSliceEqual(null, { positionMs: 0, durationMs: 0 }), false);
  assert.equal(musicSliceEqual({ positionMs: 0, durationMs: 0 }, null), false);
  assert.equal(
    musicSliceEqual(
      { positionMs: 0, durationMs: 10, a: 1 },
      { positionMs: 5, otherKey: 10, a: 1 }
    ),
    false
  );
  assert.equal(
    musicSliceEqual(
      { positionMs: 0, durationMs: 10, isPlaying: true },
      { positionMs: 500, durationMs: 200, isPlaying: true }
    ),
    true
  );
});

test('AppButton honors textStyle color override on AppIcon and ActivityIndicator', () => {
  const src = fs.readFileSync(
    path.join(repoRoot, 'frontend/src/components/AppButton.tsx'),
    'utf8'
  );
  assert.match(src, /StyleSheet\.flatten\(textStyle\)/);
  assert.match(src, /const contentColor\s*=/);
  assert.match(src, /<ActivityIndicator[^>]*color=\{contentColor\}/);
  assert.match(src, /<AppIcon[\s\S]*?color=\{contentColor\}/);
});

test('NavigationHUD and StatusSheet use narrow useAppSelector subscriptions', () => {
  for (const rel of [
    'frontend/src/components/NavigationHUD.tsx',
    'frontend/src/components/StatusSheet.tsx',
  ]) {
    const src = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    assert.equal(src.includes('useAppState('), false, `${rel} must not use useAppState()`);
    assert.equal(src.includes('useAppSelector('), true, `${rel} must use useAppSelector()`);
  }
});

test('AppContext resets appSelectorStore on provider unmount only, not on session end', () => {
  const ctx = fs.readFileSync(
    path.join(repoRoot, 'frontend/src/context/AppContext.tsx'),
    'utf8'
  );

  const sessionStart = ctx.indexOf('if (!session && trackingSessionRef.current)');
  const sessionEnd = ctx.indexOf('void locationService.stopLocationTracking();', sessionStart);
  const sessionBlock = ctx.slice(sessionStart, sessionEnd);
  assert.equal(
    sessionBlock.includes('appSelectorStore.setState(initialState)'),
    false,
    '!session cleanup must preserve signed-in user slice in appSelectorStore'
  );

  const unmountIdx = ctx.indexOf('// ── Cleanup Channel and Timers on Provider Unmount');
  const unmountEnd = ctx.indexOf('useCallback', unmountIdx);
  const unmountBlock = ctx.slice(unmountIdx, unmountEnd);
  assert.match(unmountBlock, /appSelectorStore\.setState\(initialState\)/);
});

test('ActiveDriveScreen and MusicTab bound FlatList viewport cleanly across tab switches', () => {
  const drive = fs.readFileSync(
    path.join(repoRoot, 'frontend/src/screens/ActiveDriveScreen.tsx'),
    'utf8'
  );
  assert.match(drive, /musicLayer:\s*\{[\s\S]*?\.\.\.StyleSheet\.absoluteFillObject/);
  assert.equal(/hiddenTabContent:\s*\{[^}]*top:\s*-99999/.test(drive), false);
  assert.match(drive, /hiddenTabContent:\s*\{[\s\S]*?translateX:\s*-99999/);

  const musicTab = fs.readFileSync(
    path.join(repoRoot, 'frontend/src/components/MusicTab.tsx'),
    'utf8'
  );
  assert.match(musicTab, /resultsArea:\s*\{[\s\S]*?minHeight:\s*0/);
  assert.match(musicTab, /container:\s*\{[\s\S]*?minHeight:\s*0/);
});
