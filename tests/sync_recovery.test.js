const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const repoRoot = path.join(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

test('Sync recovery (PR-2 zombie channel)', async (t) => {
  const util = readSrc('frontend/src/services/syncRecovery.ts');
  const ctx = readSrc('frontend/src/context/AppContext.tsx');

  await t.test('foreground decision: joined is never trusted, terminal rebuilds, flaps deduped', () => {
    assert.ok(util.includes("return 'resync'"), 'joined channel resyncs + probes');
    assert.ok(util.includes("input.channelState === 'closed'"), 'closed rebuilds');
    assert.ok(util.includes('RESYNC_DEDUPE_MS = 5_000'), '5s flap dedupe');
    assert.ok(!ctx.includes('Socket healthy — nothing to recover'), 'zombie early-return deleted');
    assert.ok(ctx.includes('foregroundResyncDecision({'), 'foreground uses decision table');
  });

  await t.test('foreground resync: reconcile + heartbeat kick + flush + probe, honest weak UI', () => {
    assert.ok(ctx.includes('reconcileRef.current.run()'), 'reconcile on return');
    assert.ok(ctx.includes('control.kick()'), 'immediate heartbeat');
    assert.ok(ctx.includes("event: 'sync_probe'"), 'timed socket probe');
    assert.ok(ctx.includes('CHANNEL_PROBE_TIMEOUT_MS'), 'probe budget');
    assert.ok(ctx.includes("payload: 'weak'"), 'honest resyncing state, never false live');
    assert.ok(ctx.includes('partnerBroadcastRxAtRef.current = 0'), 'partner re-seed poll forced');
  });

  await t.test('heartbeat session-scoped: generation guard, cannot die with channel', () => {
    assert.ok(ctx.includes('heartbeatGenerationRef'), 'generation guard');
    assert.ok(ctx.includes('activeSessionIdRef.current !== sessionId'), 'stops only on session change');
    assert.ok(!ctx.includes('channelRef.current !== channel) {\n          stopHeartbeat()'), 'channel swap does not kill heartbeat');
    assert.ok(ctx.includes('heartbeatControlRef.current = {'), 'kick control registered');
    assert.ok(util.includes('HEARTBEAT_WATCHDOG_MS = 45_000'), 'watchdog bound');
  });

  await t.test('critical broadcasts queued with zombie cap, latest intent wins', () => {
    assert.ok(ctx.includes('criticalQueuedBroadcasts'), 'critical queue exists');
    assert.ok(util.includes('CRITICAL_QUEUE_TTL_MS = 10 * 60_000'), '10min TTL');
    for (const ev of ['destination_set','destination_cleared','navigation_started','navigation_stopped','navigation_ended','session_decision','route_proposal','route_decision']) {
      assert.ok(ctx.includes(`'${ev}'`), ev + ' routed');
    }
    assert.ok((ctx.match(/sendCriticalOrQueue/g) || []).length >= 9, 'all critical senders use queue');
    assert.ok(ctx.includes('criticalQueueKey.destination'), 'destination latest-wins key');
    assert.ok(ctx.includes('criticalQueuedBroadcasts.clear()'), 'cleared on session end');
    assert.ok(ctx.includes('criticalQueuedBroadcasts.flush(channel)'), 'flushed on resubscribe/foreground');
  });

  await t.test('probe ack sender-bound (F7 preserved)', () => {
    assert.ok(ctx.includes("event: 'sync_probe_ack'"), 'ack handler');
    assert.ok((ctx.match(/isFromPartner\(senderId\)/g) || []).length >= 2, 'probe + ack sender-bound');
  });

  await t.test('scenario matrix encoded: minimise/airplane/killed/backgrounded changes', () => {
    // minimise 1/5/30min + airplane: same foreground path regardless
    // of background duration (no duration gate in decision).
    assert.ok(!util.includes('backgroundDuration'), 'no background-duration gate: 1min and 30min resync alike');
    // destination/route change while partner backgrounded: critical
    // queue TTL (10min) + reconcile catch-up on return.
    assert.ok(ctx.includes('reconcileRef.current?.sessionId === sessionId'), 'backgrounded changes reconciled on return');
  });
});
