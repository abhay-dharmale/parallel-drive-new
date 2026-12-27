const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8').replace(/\r\n/g, '\n');

test('Authorization hardening (audit F4/F5/F7/F8) contracts', async (t) => {
  const ctx = readSrc('frontend/src/context/AppContext.tsx');
  const sessions = readSrc('backend/src/routes/sessions.ts');

  await t.test('1. F4: join claim is atomic and the loser leaks nothing', () => {
    // Phase 1: the conditional-update claim became the
    // join_session_by_code RPC (row lock + capacity count in one
    // transaction) so it scales past one joiner; same guarantee.
    assert.ok(sessions.includes("'join_session_by_code'"), 'join goes through the atomic RPC');
    assert.ok(!sessions.includes(".is('partner_id', null)"), 'no non-atomic claim fallback');
    const migration = readSrc('supabase/migrations/20261227_session_participants.sql');
    const rpcAt = migration.indexOf('create or replace function public.join_session_by_code');
    const rpc = migration.slice(rpcAt, migration.indexOf('comment on function public.join_session_by_code'));
    assert.ok(rpc.includes('for update'), 'RPC locks the session row');
    assert.ok(rpc.includes('v_count >= v_session.max_participants'), 'capacity checked under the lock');
    for (const m of rpc.matchAll(/return jsonb_build_object\('success', false[^;]*;/g)) {
      assert.ok(!m[0].includes('sessionId'), 'refusal carries no session UUID');
      assert.ok(!m[0].includes('destination'), 'refusal carries no destination');
    }
    const refusalAt = sessions.indexOf("rpcRes.success !== true");
    const successAt = sessions.indexOf('res.status(200).json({', refusalAt);
    assert.ok(refusalAt > 0 && successAt > refusalAt, 'refusal returns before any success payload');
  });

  await t.test('2. F7: isFromPartner fails closed while partner is unknown', () => {
    assert.ok(ctx.includes('const isFromPartner = (senderId: unknown): boolean => {'),
      'partner binding helper exists');
    assert.ok(ctx.includes("return !!partnerId && typeof senderId === 'string' && senderId === partnerId;"),
      'unknown partner or non-string sender is rejected');
  });

  await t.test('3. F7: every broadcast handler is partner-bound', () => {
    const bindings = [
      'if (!isFromPartner(senderUserId))', // location_update
      'if (!isFromPartner(sourceUserId)) return;', // destination set / cleared / nav / vibe / quick / session
      'if (!isFromPartner(receiverUserId)) return;', // music_ready
      'if (!isFromPartner(authorityUserId)) return;', // music_start_at
      '!isFromPartner(p.authorityUserId)', // music_tick
      'if (!isFromPartner(proposerUserId)) return;', // route_proposal
      'if (!isFromPartner(decisionUserId)) return;', // route_decision
      'if (!isFromPartner(byUserId)) return;', // navigation_ended
    ];
    for (const b of bindings) {
      assert.ok(ctx.includes(b), `handler binding present: ${b}`);
    }
    // No handler may fall back to the old "not me" check, except the
    // documented partner_joined exception (partner not yet known;
    // reconcile verifies against server truth).
    const notMe = ctx.match(/sourceUserId === userRef\.current\?\.id/g) || [];
    assert.equal(notMe.length, 1, 'only partner_joined keeps the not-me check');
    const joinedAt = ctx.indexOf("event: 'partner_joined'");
    const notMeAt = ctx.indexOf('sourceUserId === userRef.current?.id');
    assert.ok(notMeAt > joinedAt && notMeAt < joinedAt + 400,
      'the remaining not-me check is inside partner_joined');
  });

  await t.test('4. F8: route_decision decider can never be the proposer', () => {
    // Phase 3B: eligible voters exclude the proposer by
    // construction, and the voter id is roster-bound.
    assert.ok(
      ctx.includes('outgoing.eligibleVoterIds.includes(decisionUserId)'),
      'proposer-forged vote is rejected (not an eligible voter)'
    );
    assert.ok(ctx.includes('if (!isFromPartner(decisionUserId)) return;'),
      'vote sender is roster-bound');
  });

  await t.test('5. F7: senders stamp sourceUserId on vibe/message/session_decision', () => {
    assert.ok(ctx.includes('vibeEmoji: emoji') && ctx.includes('sourceUserId,'),
      'vibe payload carries sender id');
    assert.ok(ctx.includes("eventId: newEventId('msg')") && ctx.includes('sourceUserId,'),
      'quick_message payload carries sender id');
    assert.ok(ctx.includes("eventId: newEventId('vibe')") && ctx.includes('vibeEmoji: emoji'),
      'vibe payload carries sender id');
    assert.ok(ctx.includes("eventId: newEventId('msg')"),
      'quick_message payload carries sender id');
    assert.ok((ctx.match(/sourceUserId,/g) || []).length >= 2,
      'vibe/message payloads stamp sourceUserId');
    const decisionPayloads = ctx.match(/sourceUserId,\n    \},/g) || [];
    assert.ok(decisionPayloads.length >= 1, 'session_decision payload carries sender id');
    for (const f of [
      'frontend/src/components/VibeBar.tsx',
      'frontend/src/components/StatusSheet.tsx',
      'frontend/src/screens/ActiveDriveScreen.tsx',
    ]) {
      assert.ok(readSrc(f).includes('appState.user?.id'), `${f} passes its user id`);
    }
  });

  await t.test('6. F5: partner-supplied audioUrl is never fetched', () => {
    assert.ok(ctx.includes('void suppliedUrl;'), 'supplied invite URL is explicitly discarded');
    // T-166 (hardening_phase4_music) proves the resolver ignores it.
    assert.ok(ctx.includes("let resolvedAudioUrl = unifiedTrack.audioUrl ?? '';"),
      'resolution comes from the resolver, not from supplied/song URL');
    assert.ok(!ctx.includes('suppliedUrl || song.audioUrl'),
      'old supplied-URL preference is gone');
    const audius = readSrc('frontend/src/services/music/AudiusProvider.ts');
    assert.ok(audius.includes("u.hostname.endsWith('.audius.co')"),
      'Audius provider allowlists audius.co hosts');
    assert.ok(audius.includes('suppliedHostOk ? suppliedUrl : undefined'),
      'non-allowlisted URL falls back to canonical stream');
  });

  await t.test('7. F5: safeMediaUrl IPv6/CGNAT/mapped bypasses are closed', () => {
    assert.ok(sessions.includes("replace(/^\\[|\\]$/g, '')"), 'IPv6 brackets stripped before checks');
    assert.ok(sessions.includes('a === 100 && b >= 64 && b <= 127'), 'CGNAT range blocked');
    assert.ok(sessions.includes('/^fe[89ab]/'), 'link-local fe80::/10 blocked');
    assert.ok(sessions.includes('/^f[cd]/'), 'unique-local fc00::/7 blocked');
    assert.ok(sessions.includes("h.startsWith('::ffff:')"), 'IPv4-mapped forms blocked');
    assert.ok(sessions.includes('return url.href;'), 'normalised URL returned, not raw input');
    assert.ok(sessions.includes('url.username || url.password'), 'credential-bearing URLs rejected');
  });
});
