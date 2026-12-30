const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');
const ts = require(path.join(repoRoot, 'frontend/node_modules/typescript'));

function loadTsModule(relPath) {
  const src = readSrc(relPath);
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

const P = loadTsModule('frontend/src/utils/participants.ts');
const ctx = readSrc('frontend/src/context/AppContext.tsx');
const driveMap = readSrc('frontend/src/components/DriveMap.tsx');
const activeDrive = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
const destination = readSrc('frontend/src/screens/DestinationScreen.tsx');
const join = readSrc('frontend/src/screens/JoinScreen.tsx');
const groupSvc = readSrc('frontend/src/services/sessionGroup.ts');
const privacy = readSrc('frontend/src/components/PrivacyDisclosureModal.tsx');
const home = readSrc('frontend/src/screens/HomeScreen.tsx');

const HOST = '11111111-1111-4111-8111-111111111111';
const M1 = '22222222-2222-4222-8222-222222222222';
const M2 = '33333333-3333-4333-8333-333333333333';
const M3 = '44444444-4444-4444-8444-444444444444';
const M4 = '55555555-5555-4555-8555-555555555555';

const entry = (userId, displayName, role, colorIndex, joinedAt) => ({
  userId,
  displayName,
  role,
  colorIndex,
  joinedAt,
  lastSeenAt: null,
});
const roster5 = () =>
  P.normalizeRosterEntries([
    entry(M2, 'Cid', 'member', 2, '2026-12-27T10:02:00Z'),
    entry(HOST, 'Ana', 'host', 0, '2026-12-27T10:00:00Z'),
    entry(M1, 'Ben', 'member', 1, '2026-12-27T10:01:00Z'),
    entry(M4, 'Eli', 'member', 4, '2026-12-27T10:04:00Z'),
    entry(M3, 'Dee', 'member', 3, '2026-12-27T10:03:00Z'),
  ]);

// ── Roster normalisation ──────────────────────────────────────

test('normalizeRosterEntries: join order, dedupe, malformed dropped', () => {
  assert.deepEqual(
    roster5().map((e) => e.userId),
    [HOST, M1, M2, M3, M4]
  );
  const messy = P.normalizeRosterEntries([
    entry(M1, 'Ben', 'member', 1, '2026-12-27T10:01:00Z'),
    entry(M1, 'Dupe', 'member', 3, '2026-12-27T10:03:00Z'),
    { displayName: 'No id' },
    'junk',
    null,
    { userId: M2, displayName: '  ', role: 'admin', colorIndex: 99 },
  ]);
  assert.deepEqual(messy.map((e) => e.userId), [M2, M1]); // no joinedAt sorts first
  assert.equal(messy[0].displayName, 'Driver');
  assert.equal(messy[0].role, 'member');
  assert.equal(messy[0].colorIndex, 4);
  assert.deepEqual(P.normalizeRosterEntries('nope'), []);
  assert.deepEqual(P.normalizeRosterEntries(undefined), []);
});

test('legacyRosterEntries synthesises host + first joiner', () => {
  assert.deepEqual(
    P.legacyRosterEntries({ creatorId: HOST, creatorName: 'Ana' }).map(
      (e) => [e.userId, e.role, e.colorIndex]
    ),
    [[HOST, 'host', 0]]
  );
  assert.deepEqual(
    P.legacyRosterEntries({
      creatorId: HOST,
      creatorName: 'Ana',
      partnerId: M1,
      partnerName: 'Ben',
    }).map((e) => e.userId),
    [HOST, M1]
  );
});

test('clampMaxParticipants defaults to 2, clamps 2..5', () => {
  assert.equal(P.clampMaxParticipants(undefined), 2);
  assert.equal(P.clampMaxParticipants('5'), 2);
  assert.equal(P.clampMaxParticipants(1), 2);
  assert.equal(P.clampMaxParticipants(3), 3);
  assert.equal(P.clampMaxParticipants(9), 5);
  assert.deepEqual([...P.MAX_PARTICIPANT_OPTIONS], [2, 3, 4, 5]);
});

// ── Identity-stable merge (selector discipline) ───────────────

test('mergeRosterRecords: unchanged roster returns previous array identity', () => {
  const first = P.mergeRosterRecords([], roster5());
  const second = P.mergeRosterRecords(first, roster5());
  assert.equal(second, first);
});

test('mergeRosterRecords: one rename replaces one record only', () => {
  const first = P.mergeRosterRecords([], roster5());
  const renamed = roster5().map((e) =>
    e.userId === M2 ? { ...e, displayName: 'Cidney' } : e
  );
  const second = P.mergeRosterRecords(first, renamed);
  assert.notEqual(second, first);
  for (let i = 0; i < first.length; i += 1) {
    if (first[i].userId === M2) assert.notEqual(second[i], first[i]);
    else assert.equal(second[i], first[i], first[i].userId);
  }
});

test('mergeRosterRecords: live fix survives merge, departed member drops', () => {
  let records = P.mergeRosterRecords([], roster5());
  records = P.applyParticipantFix(records, M3, {
    latitude: 18.52,
    longitude: 73.85,
    fixAt: 1_000_000,
  });
  const withoutM1 = roster5().filter((e) => e.userId !== M1);
  const merged = P.mergeRosterRecords(records, withoutM1);
  assert.deepEqual(
    merged.map((r) => r.userId),
    [HOST, M2, M3, M4]
  );
  const dee = merged.find((r) => r.userId === M3);
  assert.deepEqual(dee.location, { latitude: 18.52, longitude: 73.85 });
  assert.equal(dee.lastFixAt, 1_000_000);
});

// ── Per-member fixes ──────────────────────────────────────────

test('applyParticipantFix: only touched record changes identity', () => {
  const records = P.mergeRosterRecords([], roster5());
  const next = P.applyParticipantFix(records, M2, {
    latitude: 1,
    longitude: 2,
    fixAt: 5000,
  });
  assert.notEqual(next, records);
  next.forEach((r, i) => {
    if (r.userId === M2) assert.notEqual(r, records[i]);
    else assert.equal(r, records[i]);
  });
});

test('applyParticipantFix: stale fix and unknown member are no-ops', () => {
  let records = P.mergeRosterRecords([], roster5());
  records = P.applyParticipantFix(records, M2, {
    latitude: 1,
    longitude: 2,
    fixAt: 5000,
  });
  assert.equal(
    P.applyParticipantFix(records, M2, { latitude: 9, longitude: 9, fixAt: 4999 }),
    records
  );
  assert.equal(
    P.applyParticipantFix(records, 'outsider', { latitude: 9, longitude: 9, fixAt: 9000 }),
    records
  );
});

// ── Sender binding / selection / host ─────────────────────────

test('roster sender set: members only, never me, fail closed', () => {
  const records = P.mergeRosterRecords([], roster5());
  const set = P.rosterSenderSet(records, M2);
  assert.equal(P.isRosterSender(set, HOST, M2), true);
  assert.equal(P.isRosterSender(set, M4, M2), true);
  assert.equal(P.isRosterSender(set, M2, M2), false); // me
  assert.equal(P.isRosterSender(set, 'outsider', M2), false);
  assert.equal(P.isRosterSender(set, undefined, M2), false);
  assert.equal(P.isRosterSender(set, 42, M2), false);
  assert.equal(P.isRosterSender(new Set(), HOST, M2), false); // pre-roster
});

test('firstOther / selected fallback / host', () => {
  const records = P.mergeRosterRecords([], roster5());
  assert.equal(P.firstOtherParticipant(records, HOST).userId, M1);
  assert.equal(P.firstOtherParticipant(records, M3).userId, HOST);
  assert.equal(P.resolveSelectedParticipant(records, M3, HOST).userId, M3);
  // Selected left / selected is me / no selection -> legacy partner.
  assert.equal(P.resolveSelectedParticipant(records, 'gone', HOST).userId, M1);
  assert.equal(P.resolveSelectedParticipant(records, HOST, HOST).userId, M1);
  assert.equal(P.resolveSelectedParticipant(records, null, M2).userId, HOST);
  assert.equal(P.isHostParticipant(records, HOST), true);
  assert.equal(P.isHostParticipant(records, M1), false);
  assert.equal(P.isHostParticipant(records, null), false);
});

test('colours: legacy partner always mint, others distinct per view', () => {
  const records = P.mergeRosterRecords([], roster5());
  const byId = Object.fromEntries(records.map((r) => [r.userId, r]));
  // Host view: first joiner (legacy partner) mint, rest distinct.
  const hostView = [M1, M2, M3, M4].map((id) =>
    P.participantColor(byId[id], { isLegacyPartner: id === M1 })
  );
  assert.equal(hostView[0], '#10B981');
  assert.equal(new Set(hostView).size, 4);
  // Guest-3 view: host (legacy partner) mint, rest distinct.
  const guestView = [HOST, M1, M3, M4].map((id) =>
    P.participantColor(byId[id], { isLegacyPartner: id === HOST })
  );
  assert.equal(guestView[0], '#10B981');
  assert.equal(new Set(guestView).size, 4);
  // 2-driver: partner mint exactly as before.
  assert.equal(
    P.participantColor(byId[M1], { isLegacyPartner: true }),
    '#10B981'
  );
});

// ── Freshness / summary ───────────────────────────────────────

test('participantFreshness thresholds match legacy partner truth', () => {
  const rec = (lastFixAt) => ({ lastFixAt });
  const now = 1_000_000;
  assert.equal(P.participantFreshness(rec(null), now), 'none');
  assert.equal(P.participantFreshness(rec(now - 15_000), now), 'live');
  assert.equal(P.participantFreshness(rec(now - 15_001), now), 'stale');
  assert.equal(P.participantFreshness(rec(now - 60_000), now), 'stale');
  assert.equal(P.participantFreshness(rec(now - 120_000), now), 'paused');
  assert.equal(P.participantFreshness(rec(now - 120_001), now), 'offline');
});

test('puck hides offline/no-fix, last-seen labels honest', () => {
  const now = 1_000_000;
  const base = P.mergeRosterRecords([], roster5())[1];
  assert.equal(P.participantPuckVisible(base, now), false);
  const live = { ...base, location: { latitude: 1, longitude: 2 }, lastFixAt: now - 1000 };
  assert.equal(P.participantPuckVisible(live, now), true);
  const offline = { ...live, lastFixAt: now - 121_000 };
  assert.equal(P.participantPuckVisible(offline, now), false);
  assert.equal(P.participantLastSeenLabel(base, now), 'waiting for location');
  assert.equal(
    P.participantLastSeenLabel({ ...base, lastFixAt: now - 45_000 }, now),
    'last seen 45s ago'
  );
  assert.equal(
    P.participantLastSeenLabel({ ...base, lastFixAt: now - 180_000 }, now),
    'last seen 3m ago'
  );
});

test('rosterSummary: drivers, nearest, live/stale/offline counts', () => {
  const now = 1_000_000;
  let records = P.mergeRosterRecords([], roster5());
  records = P.applyParticipantFix(records, M1, {
    latitude: 18.53,
    longitude: 73.85,
    fixAt: now - 1000,
  });
  records = P.applyParticipantFix(records, M2, {
    latitude: 18.62,
    longitude: 73.85,
    fixAt: now - 30_000,
  });
  records = P.applyParticipantFix(records, M3, {
    latitude: 18.72,
    longitude: 73.85,
    fixAt: now - 200_000,
  });
  const summary = P.rosterSummary(records, HOST, now, {
    latitude: 18.52,
    longitude: 73.85,
  });
  assert.match(summary, /^5 drivers · nearest Ben /);
  assert.match(summary, /1 live/);
  assert.match(summary, /1 stale/);
  assert.match(summary, /1 offline/);
});

test('isUpdateRequiredResponse recognises only UPDATE_REQUIRED', () => {
  assert.equal(P.isUpdateRequiredResponse({ code: 'UPDATE_REQUIRED' }), true);
  assert.equal(P.isUpdateRequiredResponse({ code: 'SESSION_FULL' }), false);
  assert.equal(P.isUpdateRequiredResponse(null), false);
  assert.equal(P.isUpdateRequiredResponse('UPDATE_REQUIRED'), false);
});

// ── AppContext wiring ─────────────────────────────────────────

test('AppContext: roster state, actions, identity-stable reducer', () => {
  assert.match(ctx, /participants: ParticipantRecord\[\]/);
  assert.match(ctx, /selectedParticipantId: string \| null/);
  assert.match(ctx, /type: 'SET_PARTICIPANTS'/);
  assert.match(ctx, /type: 'SET_PARTICIPANT_LOCATION'/);
  assert.match(ctx, /type: 'SELECT_PARTICIPANT'/);
  assert.match(ctx, /mergeRosterRecords\(/);
  assert.match(ctx, /applyParticipantFix\(/);
  // Selection falls back when the selected member leaves.
  assert.match(ctx, /participants\.some\(\(r\) => r\.userId === state\.selectedParticipantId\)/);
});

test('AppContext: sender binding is the roster set, fail closed', () => {
  assert.match(ctx, /isRosterSender\(rosterSenderSetRef\.current, senderId, userRef\.current\?\.id\)/);
  // Legacy partner honoured only in the pre-roster window.
  assert.match(ctx, /const partnerId = partnerRef\.current\?\.id;\s+return !!partnerId/);
  // Music transport from any roster member, never me.
  assert.ok((ctx.match(/!isFromParticipant\(p\.requestingUserId\)/g) || []).length >= 3);
  assert.doesNotMatch(ctx, /expectedPartnerId/);
});

test('AppContext: location broadcasts route per member', () => {
  assert.match(ctx, /if \(senderUserId !== partnerRef\.current\?\.id\) \{\s+applyMemberFix\(/);
  // Legacy partner keeps the exact 2-driver path.
  assert.match(ctx, /applyPartnerFix\(partLat, partLng/);
  assert.match(ctx, /schedulePartnerDisconnectCheck\(fixAt\)/);
});

test('AppContext: reconcile + heartbeat converge roster, one .in() catch-up', () => {
  assert.ok((ctx.match(/normalizeRosterEntries\(/g) || []).length >= 3);
  assert.ok((ctx.match(/\.in\(\s*'user_id',/g) || []).length >= 2);
  assert.match(ctx, /joinsLocked/);
  assert.match(ctx, /hostId/);
  // Membership wake-ups + roster table listener.
  assert.match(ctx, /event: 'participant_left'/);
  assert.match(ctx, /table: 'session_participants'/);
  // Sharing gate: any other member, solo-waiting stays local.
  assert.match(ctx, /const sharing = !!partnerId \|\| hasOtherMembers/);
  // Recovery: roster membership, pending leave honoured.
  assert.match(ctx, /isRosterMember/);
  assert.match(ctx, /getPendingLeave\(\)/);
  assert.match(ctx, /sendSessionLeave\(pendingLeave\.sessionId\)/);
});

test('AppContext: per-sender destination versions + vibe throttles', () => {
  assert.match(ctx, /lastPartnerDestinationVersionRef = useRef<Map<string, number>>/);
  assert.match(ctx, /vibeThrottleBySenderRef/);
  assert.match(ctx, /const vibeAllowed = useCallback/);
});

// ── DriveMap pucks ────────────────────────────────────────────

test('DriveMap: PuckData[], shared tick, fit-all, legacy fallback', () => {
  assert.match(driveMap, /export interface PuckData/);
  assert.match(driveMap, /pucks\?: PuckData\[\]/);
  assert.match(driveMap, /onPuckPress\?: \(participantId: string\) => void/);
  // One shared interval for all pucks.
  assert.match(driveMap, /ONE shared 4Hz tick computes every member's display position/);
  assert.match(driveMap, /pucksKey/);
  // Selected drawn last (on top when overlapping).
  assert.match(driveMap, /Number\(a\.selected \?\? false\) - Number\(b\.selected \?\? false\)/);
  // Legacy singular puck unchanged when no pucks supplied.
  assert.match(driveMap, /id="partner-location-marker"/);
  // Their-route line takes the selected member colour.
  assert.match(driveMap, /partnerRouteColor \?\? '#2DD4A7'/);
});

// ── Screens ───────────────────────────────────────────────────

test('create: selector defaults to 2, sends maxParticipants + capability', () => {
  assert.match(destination, /useState\(2\)/);
  assert.match(destination, /MAX_PARTICIPANT_OPTIONS\.map/);
  assert.match(destination, /maxParticipants,/);
  assert.match(destination, /clientCapabilityFields\(\)/);
  assert.match(destination, /GROUP_LOCATION_CONSENT/);
});

test('join: capability fields, UPDATE_REQUIRED prompt, JOINS_LOCKED copy', () => {
  assert.match(join, /clientCapabilityFields\(\)/);
  assert.match(join, /isUpdateRequiredResponse\(data\)/);
  assert.match(join, /Update Parallel Drive to join/);
  assert.match(join, /case 'JOINS_LOCKED':/);
  assert.match(join, /That drive is full\./);
  assert.doesNotMatch(join, /already has two drivers/);
  assert.match(join, /GROUP_LOCATION_CONSENT_SHORT/);
});

test('group service: final backend contract endpoints + capability', () => {
  assert.match(groupSvc, /clientCapabilities: \[GROUP_CAPABILITY\]/);
  assert.match(groupSvc, /'group_sessions_v1'/);
  assert.match(groupSvc, /\/leave`/);
  assert.match(groupSvc, /\/join-lock`/);
  assert.match(groupSvc, /\/code\/rotate`/);
  assert.doesNotMatch(groupSvc, /code\/lock/);
  // Double-tap single-flight per session+action.
  assert.match(groupSvc, /const inFlight = new Map/);
  assert.match(groupSvc, /singleFlight\(`leave:\$\{sessionId\}`/);
  assert.match(groupSvc, /singleFlight\(`code-rotate:\$\{sessionId\}`/);
});

test('active drive: roster UI, meet-one target, leave/end, host controls', () => {
  assert.match(activeDrive, /resolveSelectedParticipant\(/);
  assert.match(activeDrive, /handleSelectParticipant/);
  assert.match(activeDrive, /handlePuckPress/);
  assert.match(activeDrive, /groupPucks/);
  assert.match(activeDrive, /rosterSummary\(/);
  assert.match(activeDrive, /Waiting for drivers to join/);
  assert.match(activeDrive, /joined`/);
  // Leave vs end-for-all vs 2-driver end.
  assert.match(activeDrive, /handleLeaveDrive/);
  assert.match(activeDrive, /markPendingLeave\(/);
  assert.match(activeDrive, /sendSessionLeave\(leavingSessionId\)/);
  assert.match(activeDrive, /End this drive for everyone\?/);
  assert.match(activeDrive, /End this drive for both of you\?/);
  assert.match(activeDrive, /title="Leave drive"/);
  // Host lock/rotate with guards.
  assert.match(activeDrive, /handleToggleCodeLock/);
  assert.match(activeDrive, /handleRotateCode/);
  assert.match(activeDrive, /tryAcquire\('code-lock', 700\)/);
  assert.match(activeDrive, /tryAcquire\('code-rotate', 700\)/);
  // Journey intent v2 carries the meet target.
  assert.match(activeDrive, /version: 2,/);
  assert.match(activeDrive, /targetParticipantId:\s+journeyTargetRef\.current\?\.id \?\? selectedRecord\?\.userId/);
});

test('consent copy: exact coords shared with the group, everywhere', () => {
  assert.match(P.GROUP_LOCATION_CONSENT, /exact live location/);
  assert.match(privacy, /Everyone in your drive can see your exact live location/);
  assert.match(privacy, /PRIVACY_TERMS_VERSION = 'v4'/);
  assert.doesNotMatch(privacy, /never shown to your partner/);
  assert.doesNotMatch(home, /never shown to your partner/);
  assert.doesNotMatch(home, /Never exactly where/);
});
