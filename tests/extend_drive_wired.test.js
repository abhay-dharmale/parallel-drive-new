// Full audit 2026-12-29: the extend prompt existed but no screen
// showed it, so every drive died after 6 hours; and a drive that ran
// out of time was reported as "your partner ended" it.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadGraph, readSrc } = require('./helpers/harness');

const L = loadGraph('frontend/src/utils/driveLease.ts', { pkgRoot: 'frontend' });
const screen = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
const modal = readSrc('frontend/src/components/SessionContinuationModal.tsx');
const ctx = readSrc('frontend/src/context/AppContext.tsx');

const NOW = Date.UTC(2026, 11, 29, 12);
const MIN = 60_000;
const at = (min) => new Date(NOW + min * MIN).toISOString();
const info = (lease, max = 24 * 60, scheduled = null) =>
  L.driveEndInfo(
    { leaseExpiresAt: at(lease), maxExpiresAt: at(max), scheduledEndAt: scheduled === null ? null : at(scheduled) },
    NOW
  );

test('prompt opens in the last 30 minutes, once per end time', () => {
  assert.equal(L.shouldPromptExtend(info(31), null), false);
  assert.equal(L.shouldPromptExtend(info(30), null), true);
  assert.equal(L.shouldPromptExtend(info(30), info(30).endsAtMs), false, 'dismissed');
  assert.equal(L.shouldPromptExtend(info(20), info(400).endsAtMs), true, 'a new end time asks again');
  assert.equal(L.shouldPromptExtend(info(0), null), false, 'already over');
  assert.equal(L.shouldPromptExtend(null, null), false);
});

test('an end the host chose themselves only reminds in the last 10 minutes', () => {
  assert.equal(L.shouldPromptExtend(info(29, 1440, 29), null), false);
  assert.equal(L.shouldPromptExtend(info(10, 1440, 10), null), true);
});

test('24-hour limit: no extension is offered when it could not add time', () => {
  assert.equal(info(20, 20).canExtend, false);
  assert.equal(info(20, 200).canExtend, true);
  assert.equal(info(300, 60).remainingMs, 60 * MIN, 'the earliest limit wins');
  assert.equal(L.driveEndInfo({}, NOW), null);
  assert.equal(L.driveEndInfo({ leaseExpiresAt: 'nonsense' }, NOW), null);
});

test('time left reads naturally', () => {
  assert.equal(L.timeLeftLabel(28 * MIN), '28 min');
  assert.equal(L.timeLeftLabel(10_000), '1 min');
  assert.equal(L.timeLeftLabel(340 * MIN), '5 h 40 min');
  assert.equal(L.timeLeftLabel(360 * MIN), '6 h');
});

test('a drive that ran out of time never blames a driver', () => {
  for (const reason of ['lease_expired', 'scheduled_end', 'max_duration_reached', 'waiting_timeout']) {
    assert.ok(L.driveEndedByClockText(reason), reason);
  }
  assert.equal(L.driveEndedByClockText('user_ended'), null);
  assert.equal(L.driveEndedByClockText(undefined), null);
  assert.equal((ctx.match(/driveEndedByClockText\(/g) || []).length, 6);
  assert.doesNotMatch(ctx, /=== 'max_duration_reached'/);
});

const service = (respond) => {
  const sent = [];
  const S = loadGraph('frontend/src/services/sessionGroup.ts', {
    pkgRoot: 'frontend',
    stubs: {
      'expo-constants': { __esModule: true, default: { expoConfig: { version: '1.0.0' } } },
      'frontend/src/services/supabaseClient': {
        authFetch: async (path, init) => { sent.push([path, JSON.parse(init.body)]); return respond(); },
      },
      'frontend/src/services/sessionStorage': { clearPendingLeave: async () => {}, isTerminalEndStatus: () => true },
    },
  });
  return { S, sent };
};
const reply = (status, body) => () => ({ status, json: async () => body });

test('decision call: one request for a double tap, new times returned', async () => {
  const { S, sent } = service(reply(200, { status: 'active', leaseExpiresAt: at(700), maxExpiresAt: at(1400), scheduledEndAt: null, checkinId: 'c1' }));
  const [a, b] = await Promise.all([S.sendDriveDecision('s1', 'keep_6h'), S.sendDriveDecision('s1', 'keep_6h')]);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], ['/api/sessions/s1/decision', { action: 'keep_6h' }]);
  assert.deepEqual([a.ok, a.lifecycle.leaseExpiresAt, a.lifecycle.scheduledEndAt], [true, at(700), null]);
  assert.equal(b.ok, true);
});

test('decision call: refused, already over and offline are never a success', async () => {
  const refused = await service(reply(403, { code: 'NOT_HOST' })).S.sendDriveDecision('s1', 'end_1h');
  assert.deepEqual([refused.ok, refused.code], [false, 'NOT_HOST']);
  const over = await service(reply(200, { status: 'ended' })).S.sendDriveDecision('s1', 'keep_6h');
  assert.deepEqual([over.ok, over.ended], [false, true]);
  const gone = await service(reply(410, { status: 'ended' })).S.sendDriveDecision('s1', 'keep_6h');
  assert.deepEqual([gone.ok, gone.ended], [false, true]);
  const offline = await service(() => { throw new Error('net'); }).S.sendDriveDecision('s1', 'keep_6h');
  assert.deepEqual([offline.ok, offline.status], [false, 0]);
});

test('drive screen shows the prompt with the live host flag', () => {
  assert.match(screen, /<SessionContinuationModal[\s\S]*?isHost=\{isHost\}[\s\S]*?hostName=\{hostName\}/);
  assert.match(screen, /shouldPromptExtend\(/);
  assert.match(screen, /broadcastSessionDecision\(/);
  // Ending from the prompt goes through the same confirm as the X.
  assert.match(screen, /action === 'end_now'\) \{\s*setExtendOpen\(false\);\s*setEndConfirmOpen\(true\);/);
});

test('prompt wording: group members leave, nobody is told "both participants" in a group', () => {
  assert.match(modal, /isGroupDrive && !isHost \? 'Leave Drive' : 'End Drive Now'/);
  assert.doesNotMatch(modal, /for both participants"/);
  assert.match(modal, /24 hours/);
});
