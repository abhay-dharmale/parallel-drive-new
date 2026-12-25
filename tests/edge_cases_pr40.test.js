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

test('OfflineQueue.clear drops pending broadcasts immediately', () => {
  const { OfflineQueue } = loadTsModule('frontend/src/services/networkResilience.ts');
  const queue = new OfflineQueue(8, 60_000);
  queue.enqueue('vibe', { event: 'vibe', payload: { id: 1 } }, 1_000);
  queue.enqueue('music_pause', { event: 'music_pause', payload: {} }, 1_500);
  assert.equal(queue.size, 2);

  queue.clear();
  assert.equal(queue.size, 0);
  assert.deepEqual(queue.drain(2_000), []);
});

test('AppContext clears queued broadcasts and receiver watchdog on session end and unmount', () => {
  const ctx = fs.readFileSync(
    path.join(repoRoot, 'frontend/src/context/AppContext.tsx'),
    'utf8'
  );

  assert.match(ctx, /export function clearQueuedBroadcasts\(/);

  // !session cleanup block
  const sessionCleanupStart = ctx.indexOf('if (!session && trackingSessionRef.current)');
  assert.notEqual(sessionCleanupStart, -1);
  const sessionCleanupEnd = ctx.indexOf('void locationService.stopLocationTracking();', sessionCleanupStart);
  assert.notEqual(sessionCleanupEnd, -1);
  const sessionCleanupBlock = ctx.slice(sessionCleanupStart, sessionCleanupEnd);
  assert.match(sessionCleanupBlock, /clearReceiverWatchdog\(\)/);
  assert.match(sessionCleanupBlock, /clearQueuedBroadcasts\(\)/);

  // Provider unmount cleanup block
  const unmountIdx = ctx.indexOf('// ── Cleanup Channel and Timers on Provider Unmount');
  assert.notEqual(unmountIdx, -1);
  const unmountEnd = ctx.indexOf('useCallback', unmountIdx);
  const unmountBlock = ctx.slice(unmountIdx, unmountEnd);
  assert.match(unmountBlock, /clearReceiverWatchdog\(\)/);
  assert.match(unmountBlock, /clearQueuedBroadcasts\(\)/);
});

test('AppContext flushes queued broadcasts on heartbeat recovery and adapts music_tick cadence dynamically', () => {
  const ctx = fs.readFileSync(
    path.join(repoRoot, 'frontend/src/context/AppContext.tsx'),
    'utf8'
  );

  assert.match(
    ctx,
    /heartbeatFailuresRef\.current = 0;\s*lastSyncSuccessAtRef\.current = Date\.now\(\);\s*deriveConnectionQuality\(\);\s*if \(channelSubscribedRef\.current && channelRef\.current\) \{\s*flushQueuedBroadcasts\(channelRef\.current\);\s*\}/
  );

  // Ensure music_tick uses dynamic setTimeout rescheduling rather than static setInterval
  const tickSectionIdx = ctx.indexOf('scheduleNextTick');
  assert.notEqual(tickSectionIdx, -1);
  const tickSection = ctx.slice(tickSectionIdx, tickSectionIdx + 500);
  assert.match(tickSection, /setTimeout\(/);
  assert.match(tickSection, /tickIntervalMs\(connectionQualityRef\.current\)/);
  assert.equal(/setInterval\(\s*\(\) => void sendTick\(\)/.test(ctx), false);
});
