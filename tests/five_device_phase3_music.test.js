const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');
const ts = require(path.join(repoRoot, 'frontend/node_modules/typescript'));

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
  new Function('module', 'exports', 'require', out)(mod, mod.exports, (id) => {
    if (id in stubs) return stubs[id];
    throw new Error(`unstubbed import ${id} in ${relPath}`);
  });
  return mod.exports;
}

const G = loadTsModule('frontend/src/services/music/groupSync.ts');
const T = loadTsModule('frontend/src/services/music/syncTiming.ts');
const PRO = loadTsModule('backend/src/lib/proEntitlement.ts');
const ctx = readSrc('frontend/src/context/AppContext.tsx');
const musicTab = readSrc('frontend/src/components/MusicTab.tsx');
const proAccess = readSrc('backend/src/services/proAccess.ts');
const sessionsTs = readSrc('backend/src/routes/sessions.ts');
const migration = readSrc('supabase/migrations/20261227_session_pro_grace_phase3.sql');
const idorRun = readSrc('scripts/idor-test/run.js');

const SEL = 'selector';
const A = 'member-a';
const B = 'member-b';
const C = 'member-c';
const D = 'member-d';
const EXPECTED = [A, B, C, D];
const ready = (userId, playbackPath = 'native', clockRttMs = 100) => ({
  userId,
  playbackPath,
  clockRttMs,
  readyAtMs: 0,
});

// ── Ready-set + hybrid start ────────────────────────────────────

test('hybrid start: waits for all expected, starts on last ready', () => {
  const hs = G.createHandshake('ev1', 1000, 'song1');
  assert.equal(G.recordReady(hs, ready(A), EXPECTED, 1500).kind, 'wait');
  assert.equal(G.recordReady(hs, ready(B), EXPECTED, 2000).kind, 'wait');
  assert.equal(G.recordReady(hs, ready(C), EXPECTED, 2500).kind, 'wait');
  const decision = G.recordReady(hs, ready(D), EXPECTED, 3000);
  assert.equal(decision.kind, 'start-group');
  assert.deepEqual([...decision.readyUserIds].sort(), [...EXPECTED].sort());
});

test('hybrid start: 7s timeout from invite starts with min 1 ready', () => {
  const hs = G.createHandshake('ev2', 1000, 'song1');
  assert.equal(G.recordReady(hs, ready(A), EXPECTED, 2000).kind, 'wait');
  assert.equal(G.handshakeTimeoutDecision(hs, 7999).kind, 'wait');
  const decision = G.handshakeTimeoutDecision(hs, 8000);
  assert.equal(decision.kind, 'start-group');
  assert.deepEqual(decision.readyUserIds, [A]);
  // A ready arriving after the deadline also triggers the start.
  const hs2 = G.createHandshake('ev2b', 1000, 'song1');
  assert.equal(G.recordReady(hs2, ready(B), EXPECTED, 9000).kind, 'start-group');
});

test('hybrid start: zero ready at timeout is not a group start', () => {
  const hs = G.createHandshake('ev3', 1000, 'song1');
  hs.expectedUserIds = new Set(EXPECTED);
  assert.equal(G.handshakeTimeoutDecision(hs, 20000).kind, 'wait');
});

test('declines stop the wait; all declined = solo, some ready = group', () => {
  const hs = G.createHandshake('ev4', 1000, 'song1');
  G.recordReady(hs, ready(A), EXPECTED, 1500);
  assert.equal(G.recordDeclined(hs, B, EXPECTED, 1600).kind, 'wait');
  assert.equal(G.recordDeclined(hs, C, EXPECTED, 1700).kind, 'wait');
  assert.equal(G.recordDeclined(hs, D, EXPECTED, 1800).kind, 'start-group');

  const hs2 = G.createHandshake('ev4b', 1000, 'song1');
  for (const id of EXPECTED.slice(0, 3)) {
    assert.equal(G.recordDeclined(hs2, id, EXPECTED, 1500).kind, 'wait');
  }
  assert.equal(G.recordDeclined(hs2, D, EXPECTED, 1600).kind, 'start-solo');
});

test('2-driver compat: single expected member ready starts immediately', () => {
  const hs = G.createHandshake('ev5', 1000, 'song1');
  assert.equal(G.recordReady(hs, ready(A), [A], 1100).kind, 'start-group');
});

test('start-once: markStarted only first time; late ready = targeted catch-up', () => {
  const hs = G.createHandshake('ev6', 1000, 'song1');
  G.recordReady(hs, ready(A), EXPECTED, 1500);
  assert.equal(G.markStarted(hs, 8000, 9000, 0), true);
  assert.equal(G.markStarted(hs, 8100, 9100, 0), false);
  const late = G.recordReady(hs, ready(B), EXPECTED, 12000);
  assert.deepEqual(late, { kind: 'catch-up', userId: B });
  // Watchdog resend from a started member: catch-up once, then deduped.
  assert.equal(G.recordReady(hs, ready(A), EXPECTED, 12500).kind, 'catch-up');
  assert.equal(G.recordReady(hs, ready(A), EXPECTED, 13000).kind, 'ignore');
  assert.equal(G.recordReady(hs, ready(A), EXPECTED, 16000).kind, 'catch-up');
});

test('ready-set keyed (eventId,userId): duplicate ready does not double-count', () => {
  const hs = G.createHandshake('ev7', 1000, 'song1');
  G.recordReady(hs, ready(A), EXPECTED, 1500);
  G.recordReady(hs, ready(A), EXPECTED, 1600);
  assert.equal(hs.ready.size, 1);
  assert.equal(G.allExpectedAnswered(hs), false);
});

test('margin inputs: max path need + max RTT over ready set', () => {
  const hs = G.createHandshake('ev8', 1000, 'song1');
  G.recordReady(hs, ready(A, 'native', 80), EXPECTED, 1500);
  G.recordReady(hs, ready(B, 'youtube', 420), EXPECTED, 1600);
  G.recordReady(hs, ready(C, 'connect', 200), EXPECTED, 1700);
  const inputs = G.readySetMarginInputs(hs);
  assert.equal(inputs.maxClockRttMs, 420);
  const groupMargin = T.startMarginMs('native', inputs.receiverPaths, inputs.maxClockRttMs, 0);
  const firstOnlyMargin = T.startMarginMs('native', 'native', 80, 0);
  assert.ok(groupMargin > firstOnlyMargin, `${groupMargin} > ${firstOnlyMargin}`);
  // Slowest path (youtube 950) + capped RTT allowance (210).
  assert.equal(groupMargin, 950 + 210);
  // Legacy single-receiver call unchanged.
  assert.equal(T.startMarginMs('native', 'native', 80, 0), 450 + 40);
  assert.equal(T.startMarginMs('native', null, null, 0), 950 + 100);
  assert.equal(T.startMarginMs('native', [], null, 0), 950 + 100);
});

test('outgoing registry: register/pending/clear, supersede replaces', () => {
  G.clearOutgoingHandshake();
  const hs = G.registerOutgoingInvite('ev9', 'song1', 1000, SEL, 5);
  assert.equal(G.outgoingHandshake('ev9'), hs);
  assert.equal(G.handshakePending('ev9'), false); // nobody ready yet
  G.recordReady(hs, ready(A), EXPECTED, 1500);
  assert.equal(G.handshakePending('ev9'), true);
  G.markStarted(hs, 8000, 9000, 0);
  assert.equal(G.handshakePending('ev9'), false);
  const hs2 = G.registerOutgoingInvite('ev10', 'song2', 9000, SEL, 6);
  assert.equal(G.outgoingHandshake('ev9'), null);
  assert.equal(G.outgoingHandshake(), hs2);
  G.clearOutgoingHandshake('ev10');
  assert.equal(G.outgoingHandshake(), null);
});

// ── Lease election ──────────────────────────────────────────────

test('election: deterministic successor after >5s silence, rank-staggered', () => {
  const roster = [SEL, A, B, C, D];
  assert.equal(G.electionClaimant(roster, SEL, 5000), null);
  assert.equal(G.electionClaimant(roster, SEL, 5001), A);
  assert.equal(G.electionClaimant(roster, SEL, 9999), A);
  assert.equal(G.electionClaimant(roster, SEL, 10001), B);
  assert.equal(G.electionClaimant(roster, SEL, 20001), D);
  // Authority mid-roster: candidates keep join order.
  assert.equal(G.electionClaimant(roster, B, 6000), SEL);
  assert.equal(G.electionClaimant(roster, null, 60000), null);
  assert.equal(G.electionClaimant([SEL], SEL, 60000), null);
});

test('lease claim acceptance: silence, yield, handover, replays rejected', () => {
  const base = {
    claimantUserId: A,
    previousAuthorityUserId: SEL,
    currentAuthorityUserId: SEL,
    selfUserId: B,
    rosterUserIds: [SEL, A, B, C],
    silenceMs: 6000,
  };
  assert.equal(G.leaseClaimAcceptable(base), true);
  assert.equal(G.leaseClaimAcceptable({ ...base, silenceMs: 2000 }), false);
  assert.equal(G.leaseClaimAcceptable({ ...base, viaHandover: true, silenceMs: 0 }), true);
  // Old authority yields even if it thinks it was ticking fine.
  assert.equal(
    G.leaseClaimAcceptable({ ...base, selfUserId: SEL, silenceMs: 0 }),
    true
  );
  // Replay against a stale previous authority.
  assert.equal(
    G.leaseClaimAcceptable({ ...base, currentAuthorityUserId: A }),
    false
  );
  // Outsider claimant / self claim / authority claiming itself.
  assert.equal(G.leaseClaimAcceptable({ ...base, claimantUserId: 'outsider' }), false);
  assert.equal(G.leaseClaimAcceptable({ ...base, claimantUserId: B }), false);
  assert.equal(
    G.leaseClaimAcceptable({ ...base, claimantUserId: SEL, selfUserId: B }),
    false
  );
});

// ── Deterministic ordering ──────────────────────────────────────

test('equal-seq tie-break converges regardless of arrival order', () => {
  const x = { seq: 7, senderId: 'user-x' };
  const y = { seq: 7, senderId: 'user-y' };
  assert.equal(G.musicOrderSupersedes(y, x), true);
  assert.equal(G.musicOrderSupersedes(x, y), false);
  assert.equal(G.musicOrderSupersedes(x, x), false);
  assert.equal(G.musicOrderSupersedes({ seq: 8, senderId: 'a' }, y), true);
  assert.equal(G.musicOrderSupersedes({ seq: 6, senderId: 'z' }, y), false);
});

// ── Group Always-Allow + per-member mute ────────────────────────

test('always-allow: global on, muted member prompts, others auto-accept', () => {
  assert.equal(G.alwaysAllowForSender(true, [], A), true);
  assert.equal(G.alwaysAllowForSender(true, [A], A), false);
  assert.equal(G.alwaysAllowForSender(true, [A], B), true);
  assert.equal(G.alwaysAllowForSender(false, [], A), false);
  assert.equal(G.alwaysAllowForSender(true, [], null), false);
  assert.deepEqual(G.parseMutedSenders('["a","b","a",42]'), ['a', 'b']);
  assert.deepEqual(G.parseMutedSenders('not json'), []);
  assert.deepEqual(G.parseMutedSenders(null), []);
  assert.deepEqual(G.toggleMutedSender(['a'], 'b'), ['a', 'b']);
  assert.deepEqual(G.toggleMutedSender(['a', 'b'], 'a'), ['b']);
});

// ── Group Pro + grace ───────────────────────────────────────────

const NOW = 1_800_000_000_000;
const proRow = (days) => ({ is_pro: true, expires_at_ms: NOW + days * 86400000 });
const freeRow = { is_pro: false, expires_at_ms: null };

test('group Pro: any member covers group, source labelled', () => {
  const roster = [SEL, A, B, C, D];
  const rows = new Map(roster.map((id) => [id, freeRow]));
  rows.set(C, proRow(30)); // member 4 pays
  const decision = PRO.groupProGrant({
    rosterUserIds: roster,
    rowsByUserId: rows,
    requesterId: A,
    legacyPartnerId: B,
    nowMs: NOW,
  });
  assert.equal(decision.granted, true);
  assert.equal(decision.source, 'group');
  assert.equal(decision.payerUserId, C);
  assert.equal(decision.expiresAtMs, NOW + 48 * 3600000); // 48h cap

  rows.set(C, freeRow);
  rows.set(B, proRow(1));
  assert.equal(
    PRO.groupProGrant({ rosterUserIds: roster, rowsByUserId: rows, requesterId: A, legacyPartnerId: B, nowMs: NOW }).source,
    'partner'
  );
  assert.equal(
    PRO.groupProGrant({ rosterUserIds: roster, rowsByUserId: rows, requesterId: B, legacyPartnerId: A, nowMs: NOW }).source,
    'self'
  );
});

test('group Pro: nobody pro = no grant; outsider never granted', () => {
  const roster = [SEL, A, B];
  const rows = new Map(roster.map((id) => [id, freeRow]));
  rows.set(SEL, proRow(30));
  assert.equal(
    PRO.groupProGrant({ rosterUserIds: roster, rowsByUserId: rows, requesterId: 'outsider', nowMs: NOW }).granted,
    false
  );
  rows.set(SEL, freeRow);
  assert.equal(
    PRO.groupProGrant({ rosterUserIds: roster, rowsByUserId: rows, requesterId: A, nowMs: NOW }).granted,
    false
  );
});

test('payer-leaves grace: remaining group covered to bound, payer not, expiry honoured', () => {
  const roster = [SEL, A, B]; // payer C already left
  const rows = new Map(roster.map((id) => [id, freeRow]));
  const grace = { payerUserId: C, expiresAtMs: NOW + 6 * 3600000 };
  const decision = PRO.groupProGrant({
    rosterUserIds: roster, rowsByUserId: rows, requesterId: A, grace, nowMs: NOW,
  });
  assert.equal(decision.granted, true);
  assert.equal(decision.source, 'grace');
  assert.equal(decision.expiresAtMs, grace.expiresAtMs);
  // Expired grace grants nothing.
  assert.equal(
    PRO.groupProGrant({ rosterUserIds: roster, rowsByUserId: rows, requesterId: A, grace: { payerUserId: C, expiresAtMs: NOW - 1 }, nowMs: NOW }).granted,
    false
  );
  // Grace does not grant an outsider or the payer themselves.
  assert.equal(
    PRO.groupProGrant({ rosterUserIds: roster, rowsByUserId: rows, requesterId: 'outsider', grace, nowMs: NOW }).granted,
    false
  );
  assert.equal(
    PRO.groupProGrant({ rosterUserIds: [...roster, C], rowsByUserId: rows, requesterId: C, grace, nowMs: NOW }).granted,
    false
  );
  // Present payer beats grace (fresher source).
  rows.set(B, proRow(2));
  assert.equal(
    PRO.groupProGrant({ rosterUserIds: roster, rowsByUserId: rows, requesterId: A, grace, nowMs: NOW }).source,
    'group'
  );
});

test('grace bound: min(payer expiry, session max, 48h)', () => {
  assert.equal(
    PRO.proGraceExpiresAtMs({ payerExpiresAtMs: NOW + 30 * 86400000, sessionMaxExpiresAtMs: NOW + 6 * 3600000, nowMs: NOW }),
    NOW + 6 * 3600000
  );
  assert.equal(
    PRO.proGraceExpiresAtMs({ payerExpiresAtMs: NOW + 3600000, sessionMaxExpiresAtMs: NOW + 6 * 3600000, nowMs: NOW }),
    NOW + 3600000
  );
  assert.equal(
    PRO.proGraceExpiresAtMs({ payerExpiresAtMs: NOW + 30 * 86400000, sessionMaxExpiresAtMs: null, nowMs: NOW }),
    NOW + 48 * 3600000
  );
});

// ── Wiring / source contracts ───────────────────────────────────

test('AppContext: ready-set handshake, targeted catch-up, decline, claim, handover', () => {
  for (const needle of [
    "event: 'music_declined'",
    "event: 'music_lease_claim'",
    "event: 'music_authority_handover'",
    'recordReady(',
    'recordDeclined(',
    'markStarted(',
    'targetUserId',
    'readySetMarginInputs(hs)',
    'electionClaimant(',
    'leaseClaimAcceptable({',
    'registerOutgoingInvite(actualEventId',
    'authorityUserId: userId',
  ]) {
    assert.ok(ctx.includes(needle), needle);
  }
  // Watchdog installs event + authority so ticks land.
  const watchdog = ctx.slice(ctx.indexOf('const startTimer = setTimeout'));
  assert.ok(watchdog.includes("dispatch({ type: 'SET_ACTIVE_EVENT_ID', payload: eventId })"));
  assert.ok(watchdog.includes("dispatch({ type: 'SET_TICK_AUTHORITY', payload: sourceUserId })"));
  // Background migration is targeted: no paired group re-invite.
  assert.ok(!ctx.includes('initiatePairedMigration'));
  assert.ok(ctx.includes('music_authority_handover'));
  // Snapshot persists lease holder on claim/election.
  assert.ok(ctx.includes('playbackAuthorityUserId: me'));
});

test('MusicTab: group-connected select, handshake-aware solo fallback, mute UI', () => {
  assert.ok(musicTab.includes('groupConnected'));
  assert.ok(musicTab.includes('handshakePending(eventId)'));
  assert.ok(musicTab.includes('Auto-accept picks from'));
  assert.ok(musicTab.includes('toggleMutedSender'));
  assert.ok(!musicTab.includes('both cars'));
});

test('backend: roster .in() entitlements, grace read/write, leave hook', () => {
  assert.ok(proAccess.includes(".in('user_id', missing)"));
  assert.ok(proAccess.includes("from('session_pro_grace')"));
  assert.ok(proAccess.includes('recordProGraceOnLeave'));
  assert.ok(proAccess.includes("from('session_participants')"));
  assert.ok(sessionsTs.includes('recordProGraceOnLeave({'));
  assert.ok(sessionsTs.includes('roster.map((member) => member.userId)'));
});

test('migration: grace table fail-closed, cascades, idempotent', () => {
  assert.match(migration, /create table if not exists public\.session_pro_grace/);
  assert.match(migration, /enable row level security/);
  assert.match(migration, /Intentionally no policies/);
  assert.match(migration, /references public\.sessions\(id\) on delete cascade/);
  assert.doesNotMatch(migration, /create policy/);
});

test('paywall copy pluralised, Spotify Premium per-driver stated', () => {
  const paywall = readSrc('frontend/src/components/ProPaywallModal.tsx');
  assert.ok(paywall.includes('everyone in the drive rides free'));
  assert.ok(paywall.includes('up to 5'));
  assert.ok(paywall.includes("each\n              driver's own Spotify Premium") || paywall.includes("driver's own Spotify Premium"));
  assert.ok(!paywall.includes('your partner rides free'));
  assert.ok(!paywall.includes('both cars'));
});

test('IDOR script covers group music lease, pro-grant, grace table', () => {
  for (const needle of [
    'member 3) posts music-state as selector/lease holder',
    'outsider) POST group music-state denied (no lease theft)',
    'claiming outsider D as authority resolves to participant B',
    'session_pro_grace',
    'cannot forge grace',
    'pro-grant after leaving denied',
  ]) {
    assert.ok(idorRun.includes(needle), needle);
  }
});
