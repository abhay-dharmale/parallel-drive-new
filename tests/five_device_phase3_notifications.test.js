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

const policy = loadTsModule(
  'frontend/src/services/interruptionNotifications.ts'
);
const {
  InterruptionNotificationPolicy,
  PARTNER_QUIET_MS,
  QUIET_GROUP_IDENTIFIER,
  interruptionIdentifier,
} = policy;

const member = (userId, displayName, lastFixAtMs) => ({
  userId,
  displayName,
  lastFixAtMs,
});
const SUMMARY = '4 drivers · nearest Ana 1.2 km · 2 live · 1 stale';

test('Phase 3C per-participant notifications', async (t) => {
  await t.test('quiet is per member: one quiet, others live, named notice + summary', () => {
    const p = new InterruptionNotificationPolicy();
    const now = 10_000_000;
    const notices = p.checkMembersQuiet({
      nowMs: now,
      foreground: false,
      groupSummary: SUMMARY,
      members: [
        member('ana', 'Ana', now - PARTNER_QUIET_MS - 1),
        member('ben', 'Ben', now - 5_000),
        member('cara', 'Cara', now - 10_000),
      ],
    });
    assert.equal(notices.length, 1);
    assert.equal(notices[0].kind, 'partner_quiet');
    assert.equal(notices[0].participantId, 'ana');
    assert.equal(notices[0].identifier, 'pd-interruption-partner_quiet-ana');
    assert.match(notices[0].title, /Ana/);
    assert.match(notices[0].body, /4 drivers/);
    // Same episode: no repeat.
    assert.equal(
      p.checkMembersQuiet({
        nowMs: now + 60_000,
        foreground: false,
        members: [member('ana', 'Ana', now - PARTNER_QUIET_MS - 1)],
      }).length,
      0
    );
  });

  await t.test('>=2 quiet aggregates into ONE notice, dismissing individuals', () => {
    const p = new InterruptionNotificationPolicy();
    const now = 10_000_000;
    // Ana goes quiet first: individual notice.
    let notices = p.checkMembersQuiet({
      nowMs: now,
      foreground: false,
      groupSummary: SUMMARY,
      members: [
        member('ana', 'Ana', now - PARTNER_QUIET_MS),
        member('ben', 'Ben', now),
      ],
    });
    assert.equal(notices[0].identifier, 'pd-interruption-partner_quiet-ana');
    // Ben joins the episode: single aggregate naming both.
    notices = p.checkMembersQuiet({
      nowMs: now + 60_000,
      foreground: false,
      groupSummary: SUMMARY,
      members: [
        member('ana', 'Ana', now - PARTNER_QUIET_MS),
        member('ben', 'Ben', now - PARTNER_QUIET_MS),
        member('cara', 'Cara', now + 60_000),
      ],
    });
    assert.equal(notices.length, 1, 'one aggregated notice, not a stack');
    assert.equal(notices[0].identifier, QUIET_GROUP_IDENTIFIER);
    assert.match(notices[0].title, /2 drivers/);
    assert.match(notices[0].body, /Ana and Ben/);
    assert.deepEqual(notices[0].dismissIdentifiers.sort(), [
      'pd-interruption-partner_quiet-ana',
      'pd-interruption-partner_quiet-ben',
    ]);
    // Cara goes quiet too: aggregate re-presents with all three,
    // same identifier (replaces, never stacks).
    notices = p.checkMembersQuiet({
      nowMs: now + 180_000,
      foreground: false,
      members: [
        member('ana', 'Ana', now - PARTNER_QUIET_MS),
        member('ben', 'Ben', now - PARTNER_QUIET_MS),
        member('cara', 'Cara', now - PARTNER_QUIET_MS + 60_000),
      ],
    });
    assert.equal(notices.length, 1);
    assert.equal(notices[0].identifier, QUIET_GROUP_IDENTIFIER);
    assert.match(notices[0].body, /Ana, Ben and Cara/);
  });

  await t.test('simultaneous quiet from the start is one aggregate, foreground none', () => {
    const p = new InterruptionNotificationPolicy();
    const now = 10_000_000;
    const members = [
      member('ana', 'Ana', now - PARTNER_QUIET_MS - 1),
      member('ben', 'Ben', now - PARTNER_QUIET_MS - 1),
    ];
    assert.equal(
      p.checkMembersQuiet({ nowMs: now, foreground: true, members }).length,
      0,
      'none foreground'
    );
    const notices = p.checkMembersQuiet({
      nowMs: now,
      foreground: false,
      members,
    });
    assert.equal(notices.length, 1);
    assert.equal(notices[0].identifier, QUIET_GROUP_IDENTIFIER);
  });

  await t.test('recovery is per member; aggregate updates while >=2 remain', () => {
    const p = new InterruptionNotificationPolicy();
    const now = 10_000_000;
    p.checkMembersQuiet({
      nowMs: now,
      foreground: false,
      members: [
        member('ana', 'Ana', now - PARTNER_QUIET_MS),
        member('ben', 'Ben', now - PARTNER_QUIET_MS),
        member('cara', 'Cara', now - PARTNER_QUIET_MS),
      ],
    });
    // Ana recovers, Ben+Cara remain: aggregate updates, names Ana back.
    let notices = p.observeMemberFix({
      userId: 'ana',
      foreground: false,
      displayName: 'Ana',
      stillQuiet: [
        { userId: 'ben', displayName: 'Ben' },
        { userId: 'cara', displayName: 'Cara' },
      ],
    });
    assert.equal(notices.length, 1);
    assert.equal(notices[0].identifier, QUIET_GROUP_IDENTIFIER);
    assert.match(notices[0].body, /Ana's location is back/);
    assert.match(notices[0].body, /Ben and Cara/);
    // Ben recovers, only Cara remains: recovery notice names Cara
    // still paused and dismisses the aggregate.
    notices = p.observeMemberFix({
      userId: 'ben',
      foreground: false,
      displayName: 'Ben',
      stillQuiet: [{ userId: 'cara', displayName: 'Cara' }],
    });
    assert.equal(notices[0].kind, 'partner_recovered');
    assert.equal(notices[0].participantId, 'ben');
    assert.match(notices[0].body, /Cara is still paused/);
    assert.ok(notices[0].dismissIdentifiers.includes(QUIET_GROUP_IDENTIFIER));
    // Cara recovers: plain recovery, once.
    notices = p.observeMemberFix({
      userId: 'cara',
      foreground: false,
      displayName: 'Cara',
      stillQuiet: [],
    });
    assert.equal(notices[0].kind, 'partner_recovered');
    assert.equal(
      p.observeMemberFix({ userId: 'cara', foreground: false }).length,
      0
    );
    // A member who was never quiet never "recovers".
    assert.equal(
      p.observeMemberFix({ userId: 'dan', foreground: false }).length,
      0
    );
  });

  await t.test('left member ends quiet episode; left notice supersedes quiet', () => {
    const p = new InterruptionNotificationPolicy();
    const now = 10_000_000;
    p.checkMembersQuiet({
      nowMs: now,
      foreground: false,
      members: [member('ana', 'Ana', now - PARTNER_QUIET_MS)],
    });
    const left = p.event({
      kind: 'participant_left',
      foreground: false,
      nowMs: now + 1000,
      actorId: 'ana',
      actorName: 'Ana',
      dedupeKey: 'left:s1:ana:1',
      groupSummary: SUMMARY,
    });
    assert.equal(left.kind, 'participant_left');
    assert.equal(left.identifier, 'pd-interruption-participant_left-ana');
    assert.match(left.body, /Ana left the drive/);
    assert.match(left.body, /4 drivers/);
    assert.deepEqual(left.dismissIdentifiers, [
      'pd-interruption-partner_quiet-ana',
    ]);
    // No recovery after leaving.
    assert.equal(
      p.observeMemberFix({ userId: 'ana', foreground: false }).length,
      0
    );
  });

  await t.test('joined/left kinds: per-participant id, dedupe, flap cooldown', () => {
    const p = new InterruptionNotificationPolicy();
    const joined = (nowMs, actorId, actorName, key) =>
      p.event({
        kind: 'participant_joined',
        foreground: false,
        nowMs,
        actorId,
        actorName,
        dedupeKey: key,
        groupSummary: SUMMARY,
      });
    const a = joined(0, 'ana', 'Ana', 'joined:s1:ana:1');
    assert.match(a.body, /Ana joined the drive/);
    assert.equal(a.identifier, 'pd-interruption-participant_joined-ana');
    assert.equal(a.channelId, 'drive-updates');
    assert.equal(joined(1000, 'ana', 'Ana', 'joined:s1:ana:1'), null, 'deduped');
    // Another driver joining inside Ana's cooldown still notifies.
    assert.ok(joined(2000, 'ben', 'Ben', 'joined:s1:ben:1'));
    // Ana flapping (leave+rejoin) inside her 15s cooldown is muted…
    assert.equal(joined(5000, 'ana', 'Ana', 'joined:s1:ana:2'), null);
    // …but a later genuine rejoin notifies again.
    assert.ok(joined(20_000, 'ana', 'Ana', 'joined:s1:ana:2'));
    // Foreground joined: suppressed, dedupe not consumed.
    const fg = {
      kind: 'participant_joined',
      foreground: true,
      nowMs: 40_000,
      actorId: 'cara',
      actorName: 'Cara',
      dedupeKey: 'joined:s1:cara:1',
    };
    assert.equal(p.event(fg), null);
    assert.ok(p.event({ ...fg, foreground: false }));
  });

  await t.test('cooldowns + identifiers are per participant (vibe/destination/route)', () => {
    const p = new InterruptionNotificationPolicy();
    const vibe = (nowMs, actorId, actorName, key, audience) =>
      p.event({
        kind: 'vibe_message',
        foreground: false,
        nowMs,
        actorId,
        actorName,
        dedupeKey: key,
        audience,
      });
    const ana = vibe(0, 'ana', 'Ana', 'v1', 'everyone');
    assert.equal(ana.identifier, 'pd-interruption-vibe_message-ana');
    assert.match(ana.body, /sent everyone a vibe/);
    // Ben's vibe inside Ana's 15s cooldown: not silenced.
    const ben = vibe(1000, 'ben', 'Ben', 'v2', 'targeted');
    assert.ok(ben);
    assert.match(ben.body, /sent you a vibe/);
    // Ana again inside her own cooldown: muted.
    assert.equal(vibe(2000, 'ana', 'Ana', 'v3', 'everyone'), null);
    // Destination attribution: actor named, per-actor cooldown.
    const dest = (nowMs, actorId, actorName, key) =>
      p.event({
        kind: 'destination_changed',
        foreground: false,
        nowMs,
        actorId,
        actorName,
        detail: 'Airport',
        dedupeKey: key,
        groupSummary: SUMMARY,
      });
    assert.match(dest(0, 'cara', 'Cara', 'd1').body, /Cara changed the destination to Airport/);
    assert.ok(dest(1000, 'dan', 'Dan', 'd2'), 'other actor not cooled down');
    assert.equal(dest(2000, 'cara', 'Cara', 'd3'), null, 'same actor cooled down');
    const route = p.event({
      kind: 'route_changed',
      foreground: false,
      nowMs: 0,
      actorId: 'ben',
      actorName: 'Ben',
      detail: 'suggested NH-48',
      dedupeKey: 'r1',
    });
    assert.match(route.body, /Ben changed the route: suggested NH-48/);
    assert.equal(route.identifier, 'pd-interruption-route_changed-ben');
  });

  await t.test('vibe targeted vs everyone copy with message detail', () => {
    const targeted = policy.interruptionNoticeContent(
      'vibe_message',
      'Ana',
      'coffee stop?',
      { participantId: 'ana', audience: 'targeted' }
    );
    assert.equal(targeted.body, 'coffee stop?');
    const everyone = policy.interruptionNoticeContent(
      'vibe_message',
      'Ana',
      'coffee stop?',
      { participantId: 'ana', audience: 'everyone' }
    );
    assert.match(everyone.body, /Ana to everyone: coffee stop\?/);
  });

  await t.test('2-driver compat: legacy identifiers/copy/cooldown unchanged', () => {
    const p = new InterruptionNotificationPolicy();
    const quiet = p.checkPartnerQuiet({
      nowMs: 10_000_000,
      foreground: false,
      lastPartnerFixAtMs: 10_000_000 - PARTNER_QUIET_MS,
      partnerConnected: true,
      partnerName: 'Sam',
    });
    assert.equal(quiet.identifier, 'pd-interruption-partner_quiet');
    assert.equal(quiet.title, 'Partner location paused');
    const recovered = p.observePartnerFix({
      foreground: false,
      partnerName: 'Sam',
    });
    assert.equal(recovered.title, 'Partner location is back');
    assert.deepEqual(recovered.dismissIdentifiers, [
      'pd-interruption-partner_quiet',
    ]);
    // Sync/music/ended preserved.
    assert.equal(
      interruptionIdentifier('sync_lost', 'ana'),
      'pd-interruption-sync_lost'
    );
    const ended = p.event({
      kind: 'partner_ended',
      foreground: false,
      nowMs: 0,
      actorId: 'host1',
      actorName: 'Hana',
      dedupeKey: 'ended:s1',
    });
    assert.match(ended.body, /Hana ended the driving session/);
    assert.equal(ended.identifier, 'pd-interruption-partner_ended');
    assert.equal(
      p.event({
        kind: 'partner_ended',
        foreground: false,
        nowMs: 1000,
        dedupeKey: 'ended:s1',
      }),
      null,
      'ended deduped per session across paths'
    );
    const music = p.event({
      kind: 'music_stopped',
      foreground: false,
      nowMs: 0,
      detail: '"Song"',
      dedupeKey: 'm1',
    });
    assert.equal(music.identifier, 'pd-interruption-music_stopped');
  });

  await t.test('sync episode is session-level with group summary body', () => {
    const p = new InterruptionNotificationPolicy();
    p.observeSync({ nowMs: 0, healthy: true, foreground: false });
    assert.equal(
      p.observeSync({ nowMs: 1000, healthy: false, foreground: false }),
      null
    );
    const lost = p.observeSync({
      nowMs: 100_000,
      healthy: false,
      foreground: false,
      groupSummary: SUMMARY,
    });
    assert.equal(lost.kind, 'sync_lost');
    assert.match(lost.body, /4 drivers/);
    const back = p.observeSync({
      nowMs: 200_000,
      healthy: true,
      foreground: false,
      groupSummary: SUMMARY,
    });
    assert.match(back.body, /back in sync with the drive/);
    assert.deepEqual(back.dismissIdentifiers, ['pd-interruption-sync_lost']);
  });

  await t.test('reset clears per-member episodes and cooldowns', () => {
    const p = new InterruptionNotificationPolicy();
    const now = 10_000_000;
    p.checkMembersQuiet({
      nowMs: now,
      foreground: false,
      members: [member('ana', 'Ana', now - PARTNER_QUIET_MS)],
    });
    p.reset();
    assert.equal(
      p.observeMemberFix({ userId: 'ana', foreground: false }).length,
      0
    );
    assert.equal(
      p.checkMembersQuiet({
        nowMs: now,
        foreground: false,
        members: [member('ana', 'Ana', now - PARTNER_QUIET_MS)],
      }).length,
      1,
      'fresh drive can alert again'
    );
  });
});

test('Phase 3C wiring contracts', async (t) => {
  const ctx = readSrc('frontend/src/context/AppContext.tsx');
  const svc = readSrc('frontend/src/services/interruptionNotificationService.ts');

  await t.test('all kinds wired incl joined/left, members-quiet, recovery', () => {
    for (const kind of [
      'participant_joined',
      'participant_left',
      'destination_changed',
      'route_changed',
      'partner_ended',
      'vibe_message',
      'music_stopped',
    ]) {
      assert.ok(ctx.includes(`'${kind}'`), `${kind} wired`);
    }
    assert.ok(ctx.includes('checkMembersQuiet'), 'per-member quiet check');
    assert.ok(ctx.includes('observeMemberFix'), 'per-member recovery');
    assert.ok(ctx.includes('rosterNoticeBaselineRef'), 'roster-diff baseline');
    assert.ok(ctx.includes('groupSummaryForNotice'), 'group summary body');
    assert.ok(ctx.includes('rosterSummary('), 'summary from roster util');
  });

  await t.test('attribution: actor passed at destination/route/vibe/end sites', () => {
    assert.ok(ctx.includes('actorId: sourceUserId'), 'destination/end actor');
    assert.ok(ctx.includes('actorId: proposerUserId'), 'route proposer actor');
    assert.ok(ctx.includes('actorId: decisionUserId'), 'route decider actor');
    assert.ok(ctx.includes('unknownActorOpts'), 'honest catch-up actor');
    assert.ok(ctx.includes('driveEndedActorOpts'), 'host ended actor');
  });

  await t.test('targeted vibe dropped for non-targets, audience copy wired', () => {
    assert.ok(ctx.includes('targetUserId'), 'target field read');
    assert.ok(ctx.includes("'targeted'"), 'targeted audience');
    assert.ok(ctx.includes("'everyone'"), 'everyone audience');
    assert.ok(
      ctx.includes('targetUserId !== userRef.current?.id'),
      'non-target drop'
    );
  });

  await t.test('tap opens drive for every notice; dismiss sweep by prefix', () => {
    assert.ok(svc.includes("screen: 'ActiveDrive'"), 'tap target payload');
    assert.ok(svc.includes('INTERRUPTION_CATEGORY_ID'), 'open-drive category');
    assert.ok(
      svc.includes("identifier.startsWith('pd-interruption-')"),
      'per-participant leftovers swept at drive start'
    );
    assert.ok(svc.includes('participantId'), 'participant id in payload');
  });

  await t.test('none foreground: policy gate at every entry', () => {
    const src = readSrc(
      'frontend/src/services/interruptionNotifications.ts'
    );
    assert.ok(src.includes('input.foreground'), 'foreground gate present');
    assert.ok(
      ctx.includes("RNAppState.currentState !== 'background'"),
      'foreground derived from AppState'
    );
  });

  await t.test('participant_left dismisses quiet aggregate when aggregated member leaves', () => {
    const p = new policy.InterruptionNotificationPolicy();
    const now = 10_000_000;
    const agg = p.checkMembersQuiet({
      nowMs: now,
      foreground: false,
      members: [
        { userId: 'ana', displayName: 'Ana', lastFixAtMs: now - policy.PARTNER_QUIET_MS },
        { userId: 'ben', displayName: 'Ben', lastFixAtMs: now - policy.PARTNER_QUIET_MS },
      ],
    });
    assert.equal(agg[0].identifier, policy.QUIET_GROUP_IDENTIFIER);
    const left = p.event({
      kind: 'participant_left',
      foreground: false,
      nowMs: now + 1000,
      actorId: 'ana',
      actorName: 'Ana',
      dedupeKey: 'left:s1:ana',
    });
    assert.ok(left.dismissIdentifiers.includes(policy.QUIET_GROUP_IDENTIFIER));
    assert.ok(left.dismissIdentifiers.includes('pd-interruption-partner_quiet-ana'));
  });
});
