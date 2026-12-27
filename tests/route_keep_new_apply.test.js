/**
 * Route "Keep New" apply (device test 2026-12-27): partner changed
 * route, other device got the proposal, tapped Keep New Route, and
 * the route stayed old.
 *
 * Root causes pinned here:
 *  1. Proposal identity was the per-device rank title ("Alt 1") sent
 *     as the summary + an origin-fingerprint id — neither identifies
 *     the corridor on the recipient's phone, so accept matched
 *     nothing (auto-reject) or the route already selected.
 *  2. The proposer never recorded its outgoing proposal, and the
 *     decision handler matched only the incoming slot (empty on the
 *     proposer; broadcast self:false) — every decision was dropped,
 *     so Reject never reverted the proposer's optimistic switch.
 *  3. Backend minted its own proposal id, so the decision POST named
 *     an id the backend had never seen.
 *  4. Selection was id-only; fingerprint ids change when the origin
 *     moves, so a refetch silently fell back to the primary.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8').replace(/\r\n/g, '\n');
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

const M = loadModule('frontend/src/utils/routeProposalMatch.ts');

// Two phones, different origins, same destination. Corridors:
//  primary  = NH 48 corridor, alternative = Old Highway corridor.
// Rank titles and fingerprint ids differ per device on purpose.
function option(id, title, summary, roads, extra = {}) {
  return {
    id, title, summary,
    isPrimary: title === 'Fastest',
    distanceMeters: roads.reduce((a, r) => a + r[1], 0),
    durationSeconds: 1800,
    deltaDistanceMeters: 0, deltaDurationSeconds: 0,
    steps: roads.map(([name, distanceMeters]) => ({ name, distanceMeters })),
    ...extra,
  };
}
const proposerAlt = option('route-aaa111', 'Alt 1', 'Via MG Road', [
  ['MG Road', 800], ['Old Highway', 9000], ['Station Road', 700],
], { deltaDistanceMeters: 2400, deltaDurationSeconds: 300 });
const recipientPrimary = option('route-bbb222', 'Fastest', 'Via FC Road', [
  ['FC Road', 600], ['NH 48', 11000], ['Station Road', 700],
]);
const recipientAlt = option('route-ccc333', 'Alt 2', 'Via Baner Road', [
  ['Baner Road', 900], ['Old Highway', 8200], ['Station Road', 700],
], { deltaDistanceMeters: 2100, deltaDurationSeconds: 260 });
const recipientAlts = [recipientPrimary, recipientAlt];

test('accept: Keep New matches the proposed corridor across devices', () => {
  const identity = M.routeIdentityForOption(proposerAlt, 'Airport');
  assert.deepEqual(identity.corridorRoads, ['Old Highway'],
    'major road only; origin-local streets drop out');
  const match = M.matchProposedRoute(recipientAlts, identity);
  assert.equal(match, recipientAlt,
    'recipient switches to the Old Highway corridor despite different id/title/summary');
});

test('accept: generic rank title alone never matches (old bug)', () => {
  // Legacy payload shape: title sent AS summary, no corridor roads.
  const legacy = { routeId: 'route-aaa111', routeTitle: 'Alt 1', summary: 'Alt 1' };
  assert.equal(M.matchProposedRoute(recipientAlts, legacy), null,
    'no credible match -> honest decline, not a silent no-op accept');
  // Even when recipient HAS an "Alt 1" (a different corridor), it
  // must not be picked by rank label.
  const recipientAlt1 = option('route-ddd444', 'Alt 1', 'Via FC Road', [
    ['FC Road', 600], ['NH 48', 11000],
  ]);
  assert.equal(M.matchProposedRoute([recipientPrimary, recipientAlt1], legacy), null);
});

test('accept: no shared corridor -> null (honest reject path)', () => {
  const identity = { corridorRoads: ['Coastal Road', 'Sea Link'], summary: 'Via Coastal Road' };
  assert.equal(M.matchProposedRoute(recipientAlts, identity), null);
});

test('selection survives refetch with new fingerprint ids', () => {
  const identity = M.routeIdentityForOption(recipientAlt, 'Airport');
  const refetched = [
    option('route-eee555', 'Fastest', 'Via FC Road', [['FC Road', 500], ['NH 48', 10800]]),
    option('route-fff666', 'Alt 1', 'Via Baner Road', [['Baner Road', 700], ['Old Highway', 8000], ['Station Road', 700]],
      { deltaDistanceMeters: 2000, deltaDurationSeconds: 240 }),
  ];
  const resolved = M.resolveSelectedRoute(refetched, 'route-ccc333', identity);
  assert.equal(resolved.id, 'route-fff666', 'same corridor re-matched, not primary fallback');
  // No identity + unknown id still falls back to primary.
  assert.equal(M.resolveSelectedRoute(refetched, 'gone', null).id, 'route-eee555');
});

test('stale proposal: destination changed since proposal', () => {
  assert.equal(M.isProposalStaleForDestination('Airport', 'Airport'), false);
  assert.equal(M.isProposalStaleForDestination('Airport', 'Station'), true);
  assert.equal(M.isProposalStaleForDestination(undefined, 'Station'), false);
  assert.equal(M.isProposalStaleForDestination('Airport', null), false);
});

test('decision gate: accept keeps, reject reverts, duplicate/stale ignored', () => {
  const base = { outgoingProposalId: 'prop-1' };
  assert.equal(M.routeDecisionApplyAction({ ...base, decisionProposalId: 'prop-1', decision: 'accepted' }), 'apply-accepted');
  assert.equal(M.routeDecisionApplyAction({ ...base, decisionProposalId: 'prop-1', decision: 'rejected' }), 'revert-rejected');
  // Duplicate delivery after first decision applied.
  assert.equal(M.routeDecisionApplyAction({
    ...base, decisionProposalId: 'prop-1', decision: 'accepted',
    alreadyDecidedProposalIds: new Set(['prop-1']),
  }), 'ignore');
  // Stale/unknown proposal id (superseded or forged).
  assert.equal(M.routeDecisionApplyAction({ ...base, decisionProposalId: 'prop-old', decision: 'accepted' }), 'ignore');
  // No outgoing proposal (decision for a proposal we never made).
  assert.equal(M.routeDecisionApplyAction({ outgoingProposalId: null, decisionProposalId: 'prop-1', decision: 'accepted' }), 'ignore');
  assert.equal(M.routeDecisionApplyAction({ ...base, decisionProposalId: 'prop-1', decision: 'maybe' }), 'ignore');
});

test('wiring: proposer records outgoing, decision matches it, reject reverts', () => {
  const screen = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
  const ctx = readSrc('frontend/src/context/AppContext.tsx');
  assert.ok(screen.includes("type: 'SET_OUTGOING_ROUTE_PROPOSAL'"),
    'proposer records outgoing proposal before broadcast');
  assert.ok(screen.includes('corridorRoads: identity.corridorRoads'),
    'proposal carries corridor identity');
  assert.ok(screen.includes('alternativeRouteSummary: route.summary'),
    'summary (not rank title) is sent as the summary');
  assert.ok(screen.includes('matchProposedRoute(myRoute?.alternatives, identity)'),
    'accept matches by corridor');
  assert.ok(screen.includes('await fetchRouteNow()'),
    'accept retries once with fresh alternatives before declining');
  assert.ok(screen.includes('isProposalStaleForDestination(proposal.destinationName'),
    'accept refuses stale-destination proposals');
  assert.ok(screen.includes('resolveSelectedRoute('),
    'selection re-matches corridor after refetch');
  assert.ok(ctx.includes('routeDecisionApplyAction({'),
    'decision handler gates on the outgoing proposal');
  assert.ok(ctx.includes("type: 'SET_ROUTE_DECISION_OUTCOME'"),
    'decision outcome reaches the drive screen for keep/revert');
  assert.ok(!ctx.includes('pendingProposal.proposalId !== proposalId'),
    'old dead incoming-slot decision match is gone');
});

test('wiring: one proposal id end-to-end (broadcast == backend record)', () => {
  const ctx = readSrc('frontend/src/context/AppContext.tsx');
  const sessions = readSrc('backend/src/routes/sessions.ts');
  assert.ok(ctx.includes('proposalId,\n    destinationName: destName,'),
    'frontend persists under the broadcast id');
  assert.ok(sessions.includes("'proposalId',"), 'backend allowlist accepts proposalId');
  assert.ok(sessions.includes('validation.data.proposalId ??'),
    'backend persists under the client/broadcast id');
  assert.ok(sessions.includes('ignoreDuplicates: true'),
    'retried create cannot resurrect a decided proposal');
  assert.ok(sessions.includes("'corridorRoads',"), 'backend allowlist accepts corridorRoads');
  assert.ok(sessions.includes('corridorRoads: validation.data.corridorRoads'),
    'corridor identity survives the backend round-trip (reconnect catch-up)');
});
