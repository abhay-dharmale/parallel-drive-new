// PR #45: auth 503 retry, shared vibe labels, attribution colours,
// instant end-drive.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const ts = require(path.join(repoRoot, 'frontend/node_modules/typescript'));
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8').replace(/\r\n/g, '\n');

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

test('vibes: every emoji any surface sends resolves to a real label', () => {
  const { VIBE_EMOJI, VIBE_LABELS, getVibeName } = loadTsModule(
    'frontend/src/utils/vibes.ts'
  );
  for (const [id, emoji] of Object.entries(VIBE_EMOJI)) {
    assert.equal(getVibeName(emoji), VIBE_LABELS[id], `${id} ${emoji}`);
    assert.notEqual(getVibeName(emoji), 'Vibe');
  }
  // The exact PR #45 failures + legacy alias from older builds.
  assert.equal(getVibeName('🍴'), 'Food Stop');
  assert.equal(getVibeName('🌙'), 'Need Break');
  assert.equal(getVibeName('🚻'), 'Break');
  assert.equal(getVibeName('📍'), 'Meet Here');
  assert.equal(getVibeName('✋'), 'Slow Down');
  assert.equal(getVibeName('🍔'), 'Food Stop');
  assert.equal(getVibeName(undefined), 'Vibe');
  assert.equal(getVibeName('🦄'), 'Vibe');
});

test('vibes: sheet, bar, overlay and drive screen share the one map', () => {
  // PR-6: the drive screen's quick bar moved into DriverVibeBar
  // (rendered on Drive + Music), so it is the surface that imports
  // the map now; the screen itself must not rebuild vibes inline.
  for (const rel of [
    'frontend/src/components/StatusSheet.tsx',
    'frontend/src/components/VibeBar.tsx',
    'frontend/src/components/VibeOverlay.tsx',
    'frontend/src/components/DriverVibeBar.tsx',
  ]) {
    assert.match(readSrc(rel), /from '\.\.\/utils\/vibes'/, rel);
  }
  // No surface hardcodes a vibe emoji literal any more.
  for (const rel of [
    'frontend/src/components/StatusSheet.tsx',
    'frontend/src/components/VibeBar.tsx',
    'frontend/src/components/DriverVibeBar.tsx',
  ]) {
    assert.doesNotMatch(readSrc(rel), /emoji: '/, rel);
  }
});

test('auth: transient verify failure retries once, definitive never', async () => {
  const { verifyTokenWithRetry } = loadTsModule('backend/src/lib/authVerify.ts', {
    './asyncRoutes': loadTsModule('backend/src/lib/asyncRoutes.ts'),
    './timeouts': loadTsModule('backend/src/lib/timeouts.ts'),
  });
  const noSleep = async () => {};

  // Cold-start 503-class error, then success.
  let calls = 0;
  const recovered = await verifyTokenWithRetry(
    async () => {
      calls += 1;
      return calls === 1
        ? { user: null, error: { name: 'AuthRetryableFetchError' } }
        : { user: { id: 'u1' }, error: null };
    },
    { sleepFn: noSleep }
  );
  assert.equal(calls, 2);
  assert.equal(recovered.user.id, 'u1');

  // Thrown AbortError-class, then success.
  calls = 0;
  const afterAbort = await verifyTokenWithRetry(
    async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      return { user: { id: 'u2' }, error: null };
    },
    { sleepFn: noSleep }
  );
  assert.equal(calls, 2);
  assert.equal(afterAbort.user.id, 'u2');

  // Definitive 401-class: exactly one call, no retry.
  calls = 0;
  const rejected = await verifyTokenWithRetry(
    async () => {
      calls += 1;
      return { user: null, error: { status: 401 } };
    },
    { sleepFn: noSleep }
  );
  assert.equal(calls, 1);
  assert.equal(rejected.user, null);

  // Persistent transient failure: retried once, then surfaces.
  calls = 0;
  const stillDown = await verifyTokenWithRetry(
    async () => {
      calls += 1;
      return { user: null, error: { status: 503 } };
    },
    { sleepFn: noSleep }
  );
  assert.equal(calls, 2);
  assert.equal(stillDown.user, null);
});

test('auth: client retries 503 AUTH_UNAVAILABLE once; friendly copy only', () => {
  const client = readSrc('frontend/src/services/supabaseClient.ts');
  // Retry decision moved to requestRetry.ts (post-PR #45).
  assert.match(client, /res\.status === 503/);
  assert.match(readSrc('frontend/src/services/requestRetry.ts'), /s\.code === 'AUTH_UNAVAILABLE'/);
  // Safety argument pinned: requireAuth precedes handlers.
  assert.match(client, /NO side effect happened/);

  const dest = readSrc('frontend/src/screens/DestinationScreen.tsx');
  // Copy moved to the shared helper (post-PR #45); wording unchanged.
  assert.match(dest, /START_ACTION_LABEL = 'Start driving'/);
  assert.match(readSrc('frontend/src/services/requestRetry.ts'), /Connecting to the server — please tap \$\{actionLabel\} again\./);
  assert.doesNotMatch(dest, /throw new Error\(\(errData as any\)\.error \|\| 'Failed to create drive'\)/);
});

test('attribution: colours follow basemap, text never removed', () => {
  // MapActionBar has RN imports; extract the pure helper by source.
  const src = readSrc('frontend/src/components/MapActionBar.tsx');
  const match = src.match(
    /export function attributionColorsForStyle[\s\S]*?\n}\n/
  );
  assert.ok(match, 'helper exists');
  const js = ts.transpileModule(match[0], {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const fn = new Function('exports', js + '\nreturn attributionColorsForStyle;')({});
  const dark = fn('dark');
  assert.match(dark.color, /255,255,255/);
  assert.match(dark.backgroundColor, /10,14,24/);
  for (const light of ['liberty', 'positron', 'bright']) {
    const c = fn(light);
    assert.match(c.color, /30,41,59/, light);
    assert.match(c.backgroundColor, /255,255,255/, light);
  }
  const driveMap = readSrc('frontend/src/components/DriveMap.tsx');
  assert.match(driveMap, /© OpenFreeMap • © OpenStreetMap/);
  assert.match(driveMap, /attributionColorsForStyle\(resolvedStyleId\)/);
});

test('end drive: navigation is not behind any await; F3 order kept', () => {
  const src = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
  const start = src.indexOf('const handleConfirmEndDrive');
  const end = src.indexOf('}, [channel, appState.session?.id', start);
  const handler = src.slice(start, end);
  assert.ok(handler.length > 0);
  // Handler itself is synchronous — tap → Home same frame.
  assert.match(handler, /useCallback\(\(\) => \{/);
  assert.doesNotMatch(handler, /await broadcastSessionDecisionAcked/);
  assert.doesNotMatch(handler, /await localCleanup/);
  // Notification dismissed immediately, background chain bounded.
  assert.match(handler, /dismissDriveNotification\(\)/);
  assert.match(handler, /void \(async \(\) => \{/);
  // F3: stop tracking completes before persisted session clear.
  const stopIdx = handler.indexOf('stopLocationTracking');
  const clearIdx = handler.indexOf('clearActiveSession');
  assert.ok(stopIdx !== -1 && clearIdx > stopIdx);
  assert.match(handler, /await locationService\.stopLocationTracking\(\)\.catch/);
  // Partner decision + backend end still happen (background).
  assert.match(handler, /broadcastSessionDecisionAcked\(/);
  // PATCH /end now goes through the durable sender (post-PR #45).
  assert.match(handler, /sendSessionEnd\(endingSessionId\)/);
  // Nav reset present and after dispatch.
  assert.ok(
    handler.indexOf("dispatch({ type: 'CLEAR_SESSION' })") <
      handler.indexOf("routes: [{ name: 'Home' }]")
  );
});
