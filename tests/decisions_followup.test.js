// Decisions follow-up (2026-12-30): privacy v4 re-accept, host
// silent >10min stand-in extend (keep_6h only), online-preferred
// host handover, 15-minute background lease warning, addedBy on
// reconnect snapshot, cleanup counting from activation, About.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadGraph, readSrc, startSessionsApi } = require('./helpers/harness');

console.error = () => {};
console.warn = () => {};
console.log = () => {};

const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();
const ID = '11111111-1111-4111-8111-111111111111';

// ── Backend decision endpoint ─────────────────────────────────
const member = (user_id, i, seenOffsetMs = 0) => ({
  session_id: ID, user_id, role: i ? 'member' : 'host', color_index: i,
  joined_at: iso(-HOUR + i), last_seen_at: iso(seenOffsetMs),
});
const world = ({ hostSeen = -11 * MIN, callerSeen = 0, leaseIn = 20 * MIN } = {}) => ({
  tables: {
    sessions: [{
      id: ID, code: 'ABC234', status: 'active', creator_id: 'host', partner_id: 'm1',
      max_participants: 5, joins_locked: false,
      created_at: iso(-6 * HOUR), activated_at: iso(-6 * HOUR + 20 * MIN),
      lease_expires_at: iso(leaseIn), max_expires_at: iso(18 * HOUR),
      scheduled_end_at: null,
      creator_last_seen_at: iso(hostSeen), partner_last_seen_at: iso(callerSeen),
    }],
    session_participants: [
      member('host', 0, hostSeen), member('m1', 1, callerSeen), member('m2', 2),
    ],
    session_locations: [],
    users: [],
  },
});
async function withApi(options, fn) {
  const api = await startSessionsApi(options);
  try { await fn(api); } finally { await api.close(); }
}

test('stand-in: online member extends when host silent >10min, lease moves', async () => {
  const options = world();
  await withApi(options, async (api) => {
    const before = options.tables.sessions[0].lease_expires_at;
    const res = await api.call('POST', `/${ID}/decision`, 'm1', { action: 'keep_6h' });
    assert.equal(res.status, 200);
    assert.ok(res.body.leaseExpiresAt > before);
    // A second stand-in tap now: lease is ~6h out, outside the
    // prompt window — no stacking another 6 hours.
    const again = await api.call('POST', `/${ID}/decision`, 'm2', { action: 'keep_6h' });
    assert.equal(again.status, 403);
    assert.equal(again.body.code, 'NOT_HOST');
  });
});

test('stand-in: schedule-end stays host-only even when host silent', async () => {
  await withApi(world(), async (api) => {
    for (const action of ['end_1h', 'end_2h']) {
      const res = await api.call('POST', `/${ID}/decision`, 'm1', { action });
      assert.equal(res.status, 403, action);
      assert.equal(res.body.code, 'NOT_HOST', action);
    }
  });
});

test('stand-in: refused while host seen within 10min, caller offline, or lease not near end', async () => {
  await withApi(world({ hostSeen: -9 * MIN }), async (api) => {
    assert.equal((await api.call('POST', `/${ID}/decision`, 'm1', { action: 'keep_6h' })).status, 403);
  });
  await withApi(world({ callerSeen: -5 * MIN }), async (api) => {
    assert.equal((await api.call('POST', `/${ID}/decision`, 'm1', { action: 'keep_6h' })).status, 403);
  });
  await withApi(world({ leaseIn: 2 * HOUR }), async (api) => {
    assert.equal((await api.call('POST', `/${ID}/decision`, 'm1', { action: 'keep_6h' })).status, 403);
  });
  // Legacy columns fresher than the roster row: a live host whose
  // participant-row write failed must not read as silent.
  const options = world();
  options.tables.sessions[0].creator_last_seen_at = iso();
  await withApi(options, async (api) => {
    assert.equal((await api.call('POST', `/${ID}/decision`, 'm1', { action: 'keep_6h' })).status, 403);
  });
});

// ── Pure presence / successor rules ───────────────────────────
const P = loadGraph('backend/src/lib/participants.ts', { pkgRoot: 'backend' });
const NOW = Date.UTC(2026, 11, 30, 12);
const at = (offsetMs) => new Date(NOW + offsetMs).toISOString();
const entry = (userId, role, joinedMin, seenOffsetMs) => ({
  userId, displayName: userId, role, colorIndex: joinedMin,
  joinedAt: at(joinedMin * MIN), lastSeenAt: seenOffsetMs === null ? null : at(seenOffsetMs),
});

test('canStandInExtend: silence, online caller, window, unknown presence', () => {
  const roster = [entry('host', 'host', 0, -11 * MIN), entry('m1', 'member', 1, 0)];
  const base = { roster, hostId: 'host', userId: 'm1', nowMs: NOW, endsAtMs: NOW + 20 * MIN };
  assert.equal(P.canStandInExtend(base), true);
  assert.equal(P.canStandInExtend({ ...base, userId: 'host' }), false);
  assert.equal(P.canStandInExtend({ ...base, userId: 'outsider' }), false);
  assert.equal(P.canStandInExtend({ ...base, endsAtMs: NOW + 31 * MIN }), false);
  assert.equal(P.canStandInExtend({ ...base, endsAtMs: null }), false);
  const hostUnknown = [entry('host', 'host', 0, null), entry('m1', 'member', 1, 0)];
  assert.equal(P.canStandInExtend({ ...base, roster: hostUnknown }), false);
});

test('pickHostSuccessor prefers online longest-present, falls back to longest-present', () => {
  const roster = [
    entry('host', 'host', 0, 0),
    entry('m1', 'member', 1, -60 * MIN), // longest-present but offline
    entry('m2', 'member', 2, -30_000),   // online
    entry('m3', 'member', 3, 0),         // online, joined later
  ];
  assert.equal(P.pickHostSuccessor(roster, 'host', NOW).userId, 'm2');
  const nobodyOnline = roster.map((r) => ({ ...r, lastSeenAt: at(-60 * MIN) }));
  assert.equal(P.pickHostSuccessor(nobodyOnline, 'host', NOW).userId, 'm1');
  assert.equal(P.pickHostSuccessor([roster[0]], 'host', NOW), null);
});

// ── Frontend mirror + warning policy ──────────────────────────
const L = loadGraph('frontend/src/utils/driveLease.ts', { pkgRoot: 'frontend' });

test('frontend canStandInExtend: self proof, other-driver freshness, window', () => {
  const roster = [
    { userId: 'host', role: 'host', lastSeenAt: at(-11 * MIN) },
    { userId: 'me', role: 'member', lastSeenAt: at(-30 * MIN) },
    { userId: 'other', role: 'member', lastSeenAt: at(-30_000) },
  ];
  const base = { roster, nowMs: NOW, endsAtMs: NOW + 20 * MIN };
  assert.equal(L.canStandInExtend({ ...base, userId: 'me', isSelf: true }), true);
  assert.equal(L.canStandInExtend({ ...base, userId: 'me' }), false, 'stale other');
  assert.equal(L.canStandInExtend({ ...base, userId: 'other' }), true);
  assert.equal(L.canStandInExtend({ ...base, userId: 'host', isSelf: true }), false);
  assert.equal(L.canStandInExtend({ ...base, userId: 'me', isSelf: true, endsAtMs: NOW + 40 * MIN }), false);
});

const N = loadGraph('frontend/src/services/interruptionNotifications.ts', { pkgRoot: 'frontend' });

test('lease warning: background only, once per end time, new end re-warns', () => {
  const policy = new N.InterruptionNotificationPolicy();
  const endsAt = NOW + 15 * MIN;
  // Foreground (modal owns it) neither fires nor consumes.
  assert.equal(policy.checkLeaseExpiring({ nowMs: NOW, foreground: true, endsAtMs: endsAt }), null);
  const notice = policy.checkLeaseExpiring({
    nowMs: NOW, foreground: false, endsAtMs: endsAt, endsAtLabel: '21:40',
  });
  assert.equal(notice.kind, 'lease_expiring');
  assert.match(notice.body, /21:40/);
  assert.equal(notice.channelId, N.INTERRUPTION_CHANNELS.alerts);
  // Dedupe per endsAt.
  assert.equal(policy.checkLeaseExpiring({ nowMs: NOW + MIN, foreground: false, endsAtMs: endsAt }), null);
  // Extended drive: the new end earns its own warning.
  const newEndsAt = endsAt + 6 * HOUR;
  assert.ok(policy.checkLeaseExpiring({
    nowMs: newEndsAt - 10 * MIN, foreground: false, endsAtMs: newEndsAt,
  }));
  // Too early / already over / unknown end: silent.
  const p2 = new N.InterruptionNotificationPolicy();
  assert.equal(p2.checkLeaseExpiring({ nowMs: NOW, foreground: false, endsAtMs: NOW + 16 * MIN }), null);
  assert.equal(p2.checkLeaseExpiring({ nowMs: NOW, foreground: false, endsAtMs: NOW - MIN }), null);
  assert.equal(p2.checkLeaseExpiring({ nowMs: NOW, foreground: false, endsAtMs: null }), null);
});

test('lease warning respects notification settings category', () => {
  const svc = readSrc('frontend/src/services/interruptionNotificationService.ts');
  assert.match(svc, /lease_expiring: 'session'/);
  const ctx = readSrc('frontend/src/context/AppContext.tsx');
  assert.match(ctx, /checkLeaseExpiring\(\{/);
});

// ── Cleanup counts from activation ────────────────────────────
const E = loadGraph('backend/src/lib/sessionExpiry.ts', { pkgRoot: 'backend' });

test('sessionExpiry: 24h ceiling anchors at activation, not creation', () => {
  const session = {
    id: ID, status: 'active',
    created_at: at(-25 * HOUR), activated_at: at(-1 * HOUR),
    lease_expires_at: at(5 * HOUR), max_expires_at: at(23 * HOUR),
    scheduled_end_at: null,
  };
  assert.equal(E.dueExpiryReason(session, NOW), null);
  assert.equal(
    E.dueExpiryReason({ ...session, activated_at: at(-25 * HOUR), max_expires_at: null }, NOW),
    'max_duration_reached'
  );
});

test('cleanup migration + backend fallback count from activation', () => {
  const sql = readSrc('supabase/migrations/20261230_cleanup_count_from_activation.sql');
  assert.match(sql, /ROLLBACK: re-run 20261212_cleanup_function_fix\.sql/);
  assert.equal((sql.match(/activated_at IS NULL AND created_at <= now\(\) - INTERVAL '24 hours'/g) || []).length, 2);
  assert.doesNotMatch(sql, /OR \(created_at <= now\(\) - INTERVAL '24 hours'\)/);
  const svc = readSrc('backend/src/services/sessionCleanupService.ts');
  assert.match(svc, /activated_at\.lte\.\$\{twentyFourHoursAgo\}/);
  assert.doesNotMatch(svc, /scheduled_end_at\.lte\.\$\{nowIso\},created_at/);
});

test('handover migration: online successor, fallback, rollback + apply order', () => {
  const sql = readSrc('supabase/migrations/20261230_host_handover_prefer_online.sql');
  assert.match(sql, /last_seen_at > v_now - interval '2 minutes'\) desc,\s+joined_at, color_index/);
  assert.match(sql, /ROLLBACK:/);
  assert.match(sql, /Apply order:/);
  assert.match(sql, /grant execute on function public\.leave_session\(uuid, uuid\)\s+to service_role/);
  // Mirror recompute unchanged (longest-present non-host).
  assert.match(sql, /user_id <> v_host_id\s+order by joined_at, color_index/);
});

// ── Privacy v4, addedBy reconnect, About ──────────────────────
test('privacy v4 forces re-acknowledgement', () => {
  const modal = readSrc('frontend/src/components/PrivacyDisclosureModal.tsx');
  assert.match(modal, /PRIVACY_TERMS_VERSION = 'v4'/);
  assert.match(modal, /privacy_acknowledged_\$\{PRIVACY_TERMS_VERSION\}/);
});

test('reconnect snapshot carries addedByUserId', () => {
  const ctx = readSrc('frontend/src/context/AppContext.tsx');
  assert.match(ctx, /addedByUserId: s\.lastRequestedByUserId/);
});

test('About: links centralised, website is live Vercel site, Home opens it', () => {
  const links = loadGraph('frontend/src/utils/appLinks.ts', { pkgRoot: 'frontend' });
  assert.equal(links.WEBSITE_URL, 'https://parallel-drive-new-website.vercel.app');
  assert.match(links.GITHUB_URL, /^https:\/\/github\.com\//);
  assert.match(links.PRIVACY_URL, /\/privacy$/);
  assert.match(links.TERMS_URL, /\/terms$/);
  const about = readSrc('frontend/src/components/AboutModal.tsx');
  assert.match(about, /About Parallel Drive/);
  assert.match(about, /Constants\.expoConfig\?\.version/);
  assert.match(about, /label: 'Website', url: WEBSITE_URL/);
  const home = readSrc('frontend/src/screens/HomeScreen.tsx');
  assert.match(home, /<AboutModal/);
  assert.match(home, /About Parallel Drive/);
  // Paywall shares the same constants, no second copy of the URLs.
  const paywall = readSrc('frontend/src/components/ProPaywallModal.tsx');
  assert.match(paywall, /from '..\/utils\/appLinks'/);
  assert.doesNotMatch(paywall, /vercel\.app\/(privacy|terms)/);
});

test('stand-in UI wiring: screen eligibility, prompt re-ask, honest copy', () => {
  const screen = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
  assert.match(screen, /canStandInExtend=\{standInExtend\}/);
  assert.match(screen, /answeredStandInRef/);
  const modal = readSrc('frontend/src/components/SessionContinuationModal.tsx');
  assert.match(modal, /hasn't been seen for over 10 minutes, so you can extend/);
  assert.match(modal, /Only the host can schedule its end/);
});
