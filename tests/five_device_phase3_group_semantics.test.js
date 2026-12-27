/**
 * 5-device Phase 3B group semantics:
 *  - route proposals: local-decide + tally (accept reroutes only
 *    me, proposer sees X of Y, no majority/first-decision bind,
 *    banner queue instead of stacked modals, sender-bound votes)
 *  - vibes/messages: Everyone default vs one target, overlay
 *    queue max 3 coalescing, per-sender throttle + global cap,
 *    sender colour + name from the roster
 *  - destination: anyone + attribution + cooldown + confirm
 *    clear + shared copy
 *  - backend/migration IDOR shape for votes + destination
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8').replace(/\r\n/g, '\n');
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

const G = loadTsModule('frontend/src/utils/groupSemantics.ts');
const B = loadTsModule('backend/src/lib/groupSemantics.ts');
const ctx = readSrc('frontend/src/context/AppContext.tsx');
const screen = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
const banner = readSrc('frontend/src/components/RouteProposalModal.tsx');
const statusSheet = readSrc('frontend/src/components/StatusSheet.tsx');
const overlay = readSrc('frontend/src/components/VibeOverlay.tsx');
const destModal = readSrc('frontend/src/components/DestinationModal.tsx');
const destCard = readSrc('frontend/src/components/DestinationCard.tsx');
const sessions = readSrc('backend/src/routes/sessions.ts');
const migration = readSrc(
  'supabase/migrations/20261227_group_semantics_phase3.sql'
);

const HOST = '11111111-1111-4111-8111-111111111111';
const M1 = '22222222-2222-4222-8222-222222222222';
const M2 = '33333333-3333-4333-8333-333333333333';
const M3 = '44444444-4444-4444-8444-444444444444';
const M4 = '55555555-5555-4555-8555-555555555555';
const OUTSIDER = '99999999-9999-4999-8999-999999999999';

// ── Route proposal tally ──────────────────────────────────────

test('tally: X of Y accepted, declines and pending counted', () => {
  const eligible = [M1, M2, M3, M4];
  let votes = {};
  votes = G.applyProposalVote(votes, eligible, M1, 'accepted');
  votes = G.applyProposalVote(votes, eligible, M2, 'accepted');
  votes = G.applyProposalVote(votes, eligible, M3, 'rejected');
  const tally = G.proposalTally(votes, eligible);
  assert.deepEqual(
    [tally.accepted, tally.declined, tally.pending, tally.eligible],
    [2, 1, 1, 4]
  );
  assert.equal(tally.label, '2 of 4 accepted');
});

test('tally: 2-driver is 1 of 1, majority never binds', () => {
  let votes = G.applyProposalVote({}, [M1], M1, 'rejected');
  assert.equal(G.proposalTally(votes, [M1]).label, '0 of 1 accepted');
  // Even 3 of 4 declining changes nothing but the count: the
  // pure layer exposes no apply/revert action at all.
  votes = {};
  for (const id of [M1, M2, M3]) {
    votes = G.applyProposalVote(votes, [M1, M2, M3, M4], id, 'rejected');
  }
  assert.equal(G.proposalTally(votes, [M1, M2, M3, M4]).declined, 3);
  assert.equal(G.routeDecisionApplyAction, undefined);
});

test('votes: first per voter wins; proposer/outsider/garbage ignored identity-stable', () => {
  const eligible = [M1, M2];
  const first = G.applyProposalVote({}, eligible, M1, 'accepted');
  assert.equal(G.applyProposalVote(first, eligible, M1, 'rejected'), first);
  assert.equal(G.applyProposalVote(first, eligible, HOST, 'accepted'), first);
  assert.equal(
    G.applyProposalVote(first, eligible, OUTSIDER, 'accepted'),
    first
  );
  assert.equal(G.applyProposalVote(first, eligible, M2, 'maybe'), first);
  assert.equal(G.applyProposalVote(first, eligible, null, 'accepted'), first);
  assert.equal(G.applyProposalVote(first, eligible, 42, 'accepted'), first);
});

test('incoming proposals queue max 3, dedupe, pop shows next', () => {
  let q = [];
  q = G.enqueueRouteProposal(q, { id: 'p1' });
  q = G.enqueueRouteProposal(q, { id: 'p2' });
  assert.equal(G.enqueueRouteProposal(q, { id: 'p1' }), q);
  q = G.enqueueRouteProposal(q, { id: 'p3' });
  assert.equal(G.enqueueRouteProposal(q, { id: 'p4' }), q);
  assert.deepEqual(q.map((p) => p.id), ['p1', 'p2', 'p3']);
  q = G.dequeueRouteProposal(q);
  assert.deepEqual(q.map((p) => p.id), ['p2', 'p3']);
  const empty = [];
  assert.equal(G.dequeueRouteProposal(empty), empty);
});

test('banner is not a Modal; copy is local-only; dismiss is not a vote', () => {
  assert.ok(!banner.includes('<Modal'));
  assert.ok(banner.includes('Switch my route'));
  assert.ok(banner.includes('Keep my route'));
  assert.ok(banner.includes('Switching changes only your route'));
  assert.ok(banner.includes('onDismiss'));
  assert.ok(screen.includes('queuedCount={Math.max(0, appState.routeProposalQueue.length - 1)}'));
  assert.ok(screen.includes('onDismiss={handleDismissRouteProposal}'));
  // Tally chip for the proposer.
  assert.ok(screen.includes('Your route suggestion · ${outgoingTally?.label}'));
});

test('vote broadcast is sender-bound and tally-only in AppContext', () => {
  const handler = ctx.slice(ctx.indexOf("event: 'route_decision'"));
  const body = handler.slice(0, handler.indexOf("event: 'navigation_started'"));
  assert.ok(body.includes('if (!isFromPartner(decisionUserId)) return;'));
  assert.ok(body.includes('outgoing.eligibleVoterIds.includes(decisionUserId)'));
  assert.ok(body.includes("type: 'APPLY_ROUTE_PROPOSAL_VOTE'"));
  assert.ok(!body.includes('SET_ROUTE_DECISION_OUTCOME'));
  assert.ok(!/revert/i.test(body.replace(/never reroutes or reverts/i, '')));
});

// ── Vibe targeting + overlay queue ────────────────────────────

test('targeting: absent target is Everyone (old builds), one target is exact', () => {
  assert.equal(G.vibeIsForMe(undefined, M1), true);
  assert.equal(G.vibeIsForMe(null, M1), true);
  assert.equal(G.vibeIsForMe('', M1), true);
  assert.equal(G.vibeIsForMe(M1, M1), true);
  assert.equal(G.vibeIsForMe(M2, M1), false);
  assert.equal(G.vibeIsForMe(42, M1), false);
  assert.equal(G.normalizeVibeTarget(''), null);
  assert.equal(G.normalizeVibeTarget(M1), M1);
  assert.equal(G.normalizeVibeTarget({}), null);
});

test('overlay queue: max 3, repeats coalesce to count, head never yanked', () => {
  const vibe = (id, from, emoji) => ({
    id,
    type: 'vibe',
    emoji,
    fromName: from,
    fromUserId: from,
  });
  let q = [];
  q = G.enqueueVibeOverlay(q, vibe('1', M1, '👋'));
  q = G.enqueueVibeOverlay(q, vibe('2', M1, '👋'));
  q = G.enqueueVibeOverlay(q, vibe('3', M1, '👋'));
  assert.equal(q.length, 1);
  assert.equal(q[0].count, 3);
  q = G.enqueueVibeOverlay(q, vibe('4', M2, '☕'));
  q = G.enqueueVibeOverlay(q, vibe('5', M3, '⛽'));
  assert.equal(q.length, 3);
  // Full: a new distinct vibe replaces the last waiting entry.
  q = G.enqueueVibeOverlay(q, vibe('6', M4, '🎵'));
  assert.deepEqual(q.map((v) => v.id), ['1', '4', '6']);
  q = G.dequeueVibeOverlay(q);
  assert.deepEqual(q.map((v) => v.id), ['4', '6']);
  // Targeted vs everyone from same sender do not coalesce.
  let q2 = G.enqueueVibeOverlay([], { ...vibe('a', M1, '👋') });
  q2 = G.enqueueVibeOverlay(q2, { ...vibe('b', M1, '👋'), targetedAtMe: true });
  assert.equal(q2.length, 2);
});

test('receive path: target filter before throttle/sound; roster name+colour', () => {
  for (const event of ['vibe_sent', 'quick_message']) {
    const start = ctx.indexOf(`event: '${event}'`);
    const body = ctx.slice(start, start + 2600);
    assert.ok(
      body.indexOf('vibeIsForMe(targetUserId') <
        body.indexOf('vibeAllowed('),
      `${event}: targeted-elsewhere dropped before throttle`
    );
    assert.ok(body.indexOf('vibeIsForMe(targetUserId') < body.indexOf('playVibeSound('));
    assert.ok(body.includes('fromColorIndex: sender?.colorIndex'));
    assert.ok(body.includes('rosterNameFor(sourceUserId'));
  }
  // Per-sender bucket + global cap both still gate.
  assert.ok(ctx.includes('vibeThrottleBySenderRef'));
  assert.ok(ctx.includes('bucket.allow(Date.now()) && vibeThrottleRef.current.allow(Date.now())'));
  // Overlay renders sender colour + name + coalesced count.
  assert.ok(overlay.includes('participantColor'));
  assert.ok(overlay.includes('vibe.fromName.toUpperCase()'));
  assert.ok(overlay.includes('×${vibe.count}'));
});

test('target picker: default Everyone, resets on open, group only', () => {
  assert.ok(statusSheet.includes('targets?: VibeTarget[]'));
  assert.ok(statusSheet.includes('useState<string | null>(null)'));
  assert.ok(statusSheet.includes('setTargetUserId(null);'));
  assert.ok(statusSheet.includes('Send to everyone'));
  assert.ok(statusSheet.includes('targets.length > 1'));
  assert.ok(screen.includes('targets={rosterOthers}'));
  // Broadcast carries target only when set (old receivers ignore).
  assert.ok(ctx.includes('...(targetUserId ? { targetUserId } : null)'));
});

// ── Destination governance ────────────────────────────────────

test('cooldown: other-person only, own fix instant, expires', () => {
  const last = { userId: M1, displayName: 'Ben', atMs: 1000, kind: 'set' };
  assert.equal(
    G.destinationCooldownRemainingMs({ lastChange: last, myUserId: M2, nowMs: 3000 }),
    6000
  );
  assert.equal(
    G.destinationCooldownRemainingMs({ lastChange: last, myUserId: M1, nowMs: 3000 }),
    0
  );
  assert.equal(
    G.destinationCooldownRemainingMs({ lastChange: last, myUserId: M2, nowMs: 9000 }),
    0
  );
  assert.equal(
    G.destinationCooldownRemainingMs({ lastChange: null, myUserId: M2, nowMs: 3000 }),
    0
  );
  assert.equal(G.DESTINATION_COOLDOWN_MS, 8000);
  assert.equal(B.DESTINATION_COOLDOWN_MS, G.DESTINATION_COOLDOWN_MS);
});

test('attribution label + shared copy', () => {
  assert.equal(
    G.destinationAttributionLabel(
      { userId: M1, displayName: 'Ben', atMs: 0, kind: 'set' },
      M2
    ),
    'Shared with everyone · set by Ben'
  );
  assert.equal(
    G.destinationAttributionLabel(
      { userId: M1, displayName: 'Ben', atMs: 0, kind: 'cleared' },
      M1
    ),
    'Shared with everyone · cleared by you'
  );
  assert.ok(G.SHARED_DESTINATION_COPY.includes('anyone can change it'));
  assert.ok(destModal.includes('SHARED_DESTINATION_COPY'));
  assert.ok(destModal.includes('SHARED_DESTINATION_CLEAR_COPY'));
  assert.ok(destCard.includes('destinationAttributionLabel'));
  assert.ok(screen.includes('destinationAttributionLabel('));
});

test('confirm clear is inline in modal and card, no stacked modal', () => {
  assert.ok(destModal.includes('confirmingClear'));
  assert.ok(destModal.includes('Clear for everyone'));
  assert.ok(destModal.includes('Keep it'));
  assert.ok(destCard.includes('confirmingClear'));
  assert.ok(!destModal.includes('<Modal'));
});

test('client destination change: cooldown mirror, refusal reverts, no broadcast on refusal', () => {
  const start = screen.indexOf('const handleDestinationChange');
  const body = screen.slice(start, start + 5200);
  assert.ok(body.includes('destinationCooldownRemainingMs({'));
  assert.ok(body.includes("res.status === 429 || res.status === 409"));
  assert.ok(
    body.indexOf('if (refused)') < body.indexOf('broadcastDestinationSet('),
    'refusal returns before any broadcast'
  );
  assert.ok(body.includes('destination: previous'));
});

// ── Backend pure rules ────────────────────────────────────────

test('backend cooldown mirrors frontend', () => {
  assert.deepEqual(
    B.destinationCooldown({
      lastChangedBy: M1,
      lastChangedAtMs: 1000,
      actorId: M2,
      nowMs: 3000,
    }),
    { allowed: false, retryAfterMs: 6000 }
  );
  assert.equal(
    B.destinationCooldown({
      lastChangedBy: M1,
      lastChangedAtMs: 1000,
      actorId: M1,
      nowMs: 1001,
    }).allowed,
    true
  );
  assert.equal(
    B.destinationCooldown({
      lastChangedBy: null,
      lastChangedAtMs: null,
      actorId: M2,
      nowMs: 0,
    }).allowed,
    true
  );
});

test('backend tally counts only real decisions; legacy fallback', () => {
  assert.deepEqual(
    B.tallyProposalVotes([
      { decision: 'accepted' },
      { decision: 'rejected' },
      { decision: 'accepted' },
      { decision: 'junk' },
      {},
    ]),
    { accepted: 2, declined: 1, total: 3 }
  );
  assert.deepEqual(B.normalizeVoteTally({ accepted: 2, declined: 1 }), {
    accepted: 2,
    declined: 1,
    total: 3,
  });
  assert.deepEqual(B.normalizeVoteTally(undefined, 'accepted'), {
    accepted: 1,
    declined: 0,
    total: 1,
  });
  assert.equal(
    B.isMissingGroupSemanticsColumn({ code: '42703', message: 'x' }),
    true
  );
  assert.equal(
    B.isMissingGroupSemanticsColumn({ message: 'destination_set_by missing' }),
    true
  );
  assert.equal(B.isMissingGroupSemanticsColumn({ message: 'boom' }), false);
});

// ── Backend routes + migration (IDOR shape) ───────────────────

test('destination route: participant-gated, cooldown 429, attribution is actor only', () => {
  const start = sessions.indexOf("router.post(\n  '/:id/destination'");
  const body = sessions.slice(start, start + 6500);
  assert.ok(body.includes('isSessionParticipant(session, userId)'));
  assert.ok(body.includes("code: 'NOT_PARTICIPANT'"));
  assert.ok(body.includes("code: 'DESTINATION_COOLDOWN'"));
  assert.ok(body.includes('destination_set_by: userId'));
  assert.ok(!body.includes('body.destinationSetBy'));
  assert.ok(body.includes(".eq('destination_version', currentVersion)"));
});

test('decision route: vote response carries tally, outsider 403 no data', () => {
  const start = sessions.indexOf("['/:id/route-proposal/:proposalId/decision'");
  const body = sessions.slice(start, start + 5200);
  assert.ok(body.includes("case 'UNAUTHORIZED':"));
  assert.ok(body.includes("code: 'NOT_PARTICIPANT'"));
  assert.ok(body.includes('normalizeVoteTally(rpcRes.tally'));
  assert.ok(body.includes('duplicate: Boolean(rpcRes.duplicate)'));
  assert.ok(body.includes('tally,'));
});

test('active proposal: not mine, not already voted, counts only', () => {
  const start = sessions.indexOf("router.get(\n  '/:id/route-proposals/active'");
  const body = sessions.slice(start, start + 6000);
  assert.ok(body.includes(".neq('created_by', userId)"));
  assert.ok(body.includes('votedIds.has(proposal.id)'));
  assert.ok(body.includes('tallyProposalVotes(rows)'));
  assert.ok(body.includes("getActiveSessionParticipant(id, userId)"));
});

test('migration: votes table fail-closed, RPC local-vote only', () => {
  assert.ok(migration.includes('create table if not exists public.session_route_proposal_votes'));
  assert.ok(migration.includes('primary key (proposal_id, voter_id)'));
  assert.ok(migration.includes('enable row level security'));
  assert.ok(
    migration.includes(
      'revoke all on public.session_route_proposal_votes from public, anon, authenticated'
    )
  );
  assert.ok(!/grant select on public\.session_route_proposal_votes to authenticated/.test(migration));
  // Membership + session-scoped proposal + self-vote refusal.
  assert.ok(migration.includes('session_participants sp'));
  assert.ok(migration.includes('where id = p_proposal_id and session_id = p_session_id'));
  assert.ok(migration.includes("'SELF_DECISION'"));
  assert.ok(migration.includes("'UNAUTHORIZED'"));
  // First vote wins, tally returned.
  assert.ok(migration.includes('on conflict (proposal_id, voter_id) do nothing'));
  assert.ok(migration.includes("'VOTE_RECORDED'"));
  assert.ok(migration.includes("'tally'"));
  // The binding behaviours are gone: no global status flip, no
  // destination version bump on accept.
  assert.ok(!migration.includes('set\n    status = p_decision'));
  assert.ok(!migration.includes('destination_version = v_session.destination_version + 1'));
  assert.ok(!migration.includes('responded_by = p_responder_id'));
  // Attribution columns.
  assert.ok(migration.includes('add column if not exists destination_set_by'));
  assert.ok(migration.includes('add column if not exists destination_set_at'));
  // RPC stays service-role only.
  assert.ok(
    migration.includes(
      'revoke execute on function public.decide_route_proposal(uuid, text, uuid, text) from public, anon, authenticated'
    )
  );
});
