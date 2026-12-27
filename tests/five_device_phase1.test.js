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

const P = loadTsModule('backend/src/lib/participants.ts');
const migration = readSrc('supabase/migrations/20261227_session_participants.sql');
const sessionsTs = readSrc('backend/src/routes/sessions.ts');
const participantsSvc = readSrc('backend/src/services/sessionParticipants.ts');
const idorRun = readSrc('scripts/idor-test/run.js');

const HOST = '11111111-1111-4111-8111-111111111111';
const M1 = '22222222-2222-4222-8222-222222222222';
const M2 = '33333333-3333-4333-8333-333333333333';
const M3 = '44444444-4444-4444-8444-444444444444';

// ── parseMaxParticipants ──────────────────────────────────────

test('maxParticipants defaults to 2 (old clients / unchanged behaviour)', () => {
  assert.deepEqual(P.parseMaxParticipants(undefined), { ok: true, value: 2 });
  assert.deepEqual(P.parseMaxParticipants(null), { ok: true, value: 2 });
});

test('maxParticipants accepts integers 2..5 only', () => {
  for (const v of [2, 3, 4, 5]) assert.deepEqual(P.parseMaxParticipants(v), { ok: true, value: v });
  for (const v of [0, 1, 6, 2.5, '3', true, {}, []]) {
    assert.equal(P.parseMaxParticipants(v).ok, false, String(v));
  }
});

// ── Roster normalisation / legacy synthesis ───────────────────

test('normalizeRoster sorts by join order, dedupes, drops malformed', () => {
  const roster = P.normalizeRoster([
    { userId: M2, displayName: 'Cid', role: 'member', colorIndex: 2, joinedAt: '2026-12-27T10:02:00Z', lastSeenAt: null },
    { userId: HOST, displayName: 'Ana', role: 'host', colorIndex: 0, joinedAt: '2026-12-27T10:00:00Z', lastSeenAt: '2026-12-27T10:05:00Z' },
    { userId: M1, displayName: 'Ben', role: 'member', colorIndex: 1, joinedAt: '2026-12-27T10:01:00Z', lastSeenAt: null },
    { userId: M1, displayName: 'Dupe', role: 'member', colorIndex: 3, joinedAt: '2026-12-27T10:03:00Z' },
    { displayName: 'No id' },
    'junk',
    null,
  ]);
  assert.deepEqual(roster.map((p) => p.userId), [HOST, M1, M2]);
  assert.deepEqual(roster.map((p) => p.colorIndex), [0, 1, 2]);
  assert.equal(roster[0].role, 'host');
  assert.deepEqual(P.normalizeRoster('nope'), []);
  assert.deepEqual(P.normalizeRoster(undefined), []);
});

test('legacyRoster synthesises host + mirrored first joiner', () => {
  const waiting = P.legacyRoster({ creator_id: HOST, partner_id: null, creatorName: 'Ana' });
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].role, 'host');
  assert.equal(waiting[0].colorIndex, 0);

  const active = P.legacyRoster({
    creator_id: HOST, partner_id: M1, creatorName: 'Ana', partnerName: 'Ben',
    created_at: '2026-12-27T10:00:00Z', activated_at: '2026-12-27T10:01:00Z',
  });
  assert.deepEqual(active.map((p) => [p.userId, p.role, p.colorIndex]), [
    [HOST, 'host', 0], [M1, 'member', 1],
  ]);
});

test('mergeRoster: DB rows win, missing legacy members synthesised', () => {
  const merged = P.mergeRoster(
    [{ userId: M2, displayName: 'Cid', role: 'member', colorIndex: 2, joinedAt: '2026-12-27T10:02:00Z', lastSeenAt: null }],
    { creator_id: HOST, partner_id: M1, creatorName: 'Ana', partnerName: 'Ben',
      created_at: '2026-12-27T10:00:00Z', activated_at: '2026-12-27T10:01:00Z' }
  );
  assert.deepEqual(merged.map((p) => p.userId), [HOST, M1, M2]);
});

// ── Legacy partner* fields ────────────────────────────────────

test('legacyPartnerFields matches old 2-driver heartbeat for both sides', () => {
  const roster = P.legacyRoster({
    creator_id: HOST, partner_id: M1, creatorName: 'Ana', partnerName: 'Ben',
  });
  assert.deepEqual(P.legacyPartnerFields(roster, HOST, 'active'),
    { partnerId: M1, partnerName: 'Ben', partnerConnected: true });
  assert.deepEqual(P.legacyPartnerFields(roster, M1, 'active'),
    { partnerId: HOST, partnerName: 'Ana', partnerConnected: true });
  // Waiting host: no partner yet, not connected.
  const waiting = P.legacyRoster({ creator_id: HOST, partner_id: null });
  assert.deepEqual(P.legacyPartnerFields(waiting, HOST, 'waiting'),
    { partnerId: null, partnerName: null, partnerConnected: false });
});

test('legacyPartnerFields is first other member in a 5-roster', () => {
  const roster = P.normalizeRoster([
    { userId: HOST, displayName: 'Ana', role: 'host', colorIndex: 0, joinedAt: '2026-12-27T10:00:00Z' },
    { userId: M1, displayName: 'Ben', role: 'member', colorIndex: 1, joinedAt: '2026-12-27T10:01:00Z' },
    { userId: M2, displayName: 'Cid', role: 'member', colorIndex: 2, joinedAt: '2026-12-27T10:02:00Z' },
    { userId: M3, displayName: 'Dee', role: 'member', colorIndex: 3, joinedAt: '2026-12-27T10:03:00Z' },
  ]);
  assert.equal(P.legacyPartnerFields(roster, M3, 'active').partnerId, HOST);
  assert.equal(P.legacyPartnerFields(roster, HOST, 'active').partnerId, M1);
  assert.equal(P.firstOtherMember(roster, M2).userId, HOST);
  assert.equal(P.isRosterMember(roster, M3), true);
  assert.equal(P.isRosterMember(roster, 'outsider'), false);
});

// ── Music authority ───────────────────────────────────────────

test('resolveMusicAuthority keeps selector, never forces creator', () => {
  const members = new Set([HOST, M1]);
  const isParticipant = (id) => members.has(id);
  // Partner selected the track: authority is the partner.
  assert.equal(P.resolveMusicAuthority({ claimed: M1, actorId: M1, isParticipant }), M1);
  // Non-authority pause persists with the tick holder as authority.
  assert.equal(P.resolveMusicAuthority({ claimed: M1, actorId: HOST, isParticipant }), M1);
  // Outsider/garbage claim falls back to the authenticated actor.
  assert.equal(P.resolveMusicAuthority({ claimed: 'outsider', actorId: HOST, isParticipant }), HOST);
  assert.equal(P.resolveMusicAuthority({ claimed: undefined, actorId: M1, isParticipant }), M1);
  assert.equal(P.resolveMusicAuthority({ claimed: 42, actorId: M1, isParticipant }), M1);
});

// ── Migration-pending detection ───────────────────────────────

test('isMigrationMissingError recognises missing RPC/table/column only', () => {
  assert.equal(P.isMigrationMissingError({ code: 'PGRST202', message: 'x' }), true);
  assert.equal(P.isMigrationMissingError({ code: '42P01', message: 'x' }), true);
  assert.equal(P.isMigrationMissingError({ code: '42703', message: 'x' }), true);
  assert.equal(P.isMigrationMissingError({
    message: 'Could not find the function public.join_session_by_code in the schema cache',
  }), true);
  assert.equal(P.isMigrationMissingError({ code: '23505', message: 'duplicate key' }), false);
  assert.equal(P.isMigrationMissingError({ message: 'connection reset' }), false);
  assert.equal(P.isMigrationMissingError(null), false);
});

// ── Migration contract ────────────────────────────────────────

test('migration: capacity defaults to 2 and is range-checked 2..5', () => {
  assert.match(migration, /add column if not exists max_participants integer not null default 2/);
  assert.match(migration, /check \(max_participants between 2 and 5\)/);
  assert.match(migration, /alter table public\.sessions alter column max_participants set not null/);
});

test('migration: participants table shape, PK, colour uniqueness', () => {
  assert.match(migration, /create table if not exists public\.session_participants/);
  assert.match(migration, /role\s+text\s+not null check \(role in \('host', 'member'\)\)/);
  assert.match(migration, /primary key \(session_id, user_id\)/);
  assert.match(migration, /unique \(session_id, color_index\)/);
  assert.match(migration, /color_index integer\s+not null check \(color_index between 0 and 4\)/);
  assert.match(migration, /references public\.sessions\(id\) on delete cascade/);
  assert.match(migration, /alter table public\.session_participants enable row level security/);
});

test('migration: backfill host (0) + partner (1), idempotent', () => {
  assert.match(migration, /select s\.id, s\.creator_id, 'host', s\.created_at, s\.creator_last_seen_at, 0/);
  assert.match(migration, /select s\.id, s\.partner_id, 'member'/);
  assert.ok((migration.match(/on conflict do nothing/g) || []).length >= 4);
});

test('migration: seat_tier defaults to covering 2', () => {
  assert.match(migration, /add column if not exists seat_tier integer not null default 2/);
  assert.match(migration, /check \(seat_tier between 2 and 5\)/);
});

test('migration: is_live_session_member is roster-based with legacy fallback + expiry', () => {
  const fn = migration.slice(
    migration.indexOf('create or replace function public.is_live_session_member'),
    migration.indexOf('revoke execute on function public.is_live_session_member')
  );
  assert.match(fn, /p_user_id = auth\.uid\(\)/);
  assert.match(fn, /from public\.session_participants sp/);
  assert.match(fn, /or s\.creator_id = p_user_id/);
  assert.match(fn, /or s\.partner_id = p_user_id/);
  assert.match(fn, /s\.status = 'waiting' and s\.created_at > now\(\) - interval '2 hours'/);
  assert.match(fn, /s\.lease_expires_at is null or s\.lease_expires_at > now\(\)/);
  assert.match(fn, /security definer/);
  assert.doesNotMatch(fn, /'ended'/); // ended excluded by only waiting/active branches
});

test('migration: participants RLS is select-only via helper, no client writes', () => {
  const policies = [...migration.matchAll(/create policy "([^"]+)"\s+on public\.session_participants for (\w+)/g)];
  assert.deepEqual(policies.map((m) => [m[1], m[2]]), [['participants_select_live_member', 'select']]);
  assert.match(migration, /using \(public\.is_live_session_member\(session_id, auth\.uid\(\)\)\)/);
  assert.match(migration, /revoke all on public\.session_participants from public, anon, authenticated/);
  assert.match(migration, /grant select on public\.session_participants to authenticated/);
  assert.match(migration, /grant all on public\.session_participants to service_role/);
});

test('migration: sessions/music/proposals select via helper; users_select_partner expiry-gated', () => {
  assert.match(migration, /create policy "sessions_select_live_participant"[\s\S]*?using \(public\.is_live_session_member\(id, auth\.uid\(\)\)\)/);
  assert.match(migration, /create policy "music_state_select_participant"[\s\S]*?using \(public\.is_live_session_member\(session_id, auth\.uid\(\)\)\)/);
  assert.match(migration, /create policy "route_proposals_select_participant"[\s\S]*?is_live_session_member\(session_id, auth\.uid\(\)\)[\s\S]*?s\.status = 'active'/);
  const usersPolicy = migration.slice(migration.indexOf('create policy "users_select_partner"'));
  assert.match(usersPolicy, /lease_expires_at is null or s\.lease_expires_at > now\(\)/);
  assert.match(usersPolicy, /from public\.session_participants me/);
  assert.match(usersPolicy, /from public\.session_participants them/);
});

test('migration: join RPC locks, caps, rejoins, mirrors, activates once, service_role only', () => {
  const fn = migration.slice(
    migration.indexOf('create or replace function public.join_session_by_code'),
    migration.indexOf('comment on function public.join_session_by_code')
  );
  assert.match(fn, /for update/); // session row lock
  assert.match(fn, /v_count >= v_session\.max_participants/);
  assert.match(fn, /'SESSION_FULL'/);
  assert.match(fn, /'SESSION_NOT_FOUND'/);
  assert.match(fn, /'SESSION_EXPIRED'/);
  assert.match(fn, /'CANNOT_JOIN_OWN_SESSION'/);
  assert.match(fn, /'rejoined', true/);
  assert.match(fn, /generate_series\(1, 4\)/); // colour assignment
  assert.match(fn, /partner_id = coalesce\(partner_id, p_user_id\)/); // mirror first joiner only
  assert.match(fn, /lease_expires_at = v_now \+ interval '6 hours'/);
  assert.match(fn, /max_expires_at = v_now \+ interval '24 hours'/);
  // Activation stamps live only in the waiting branch.
  const waitingBranch = fn.slice(fn.indexOf("if v_session.status = 'waiting' then\n    -- First activation"));
  assert.match(waitingBranch, /activated_at = v_now/);
  assert.match(migration, /revoke execute on function public\.join_session_by_code\(text, uuid, text\)\s+from public, anon, authenticated/);
  assert.match(migration, /grant execute on function public\.join_session_by_code\(text, uuid, text\)\s+to service_role/);
  // Refusals carry no session id/destination.
  for (const m of fn.matchAll(/return jsonb_build_object\('success', false[^;]*;/g)) {
    assert.doesNotMatch(m[0], /sessionId|destination/);
  }
});

test('migration: save_music_state persists selector authority, roster-checked', () => {
  const fn = migration.slice(
    migration.indexOf('create or replace function public.save_music_state'),
    migration.indexOf('create or replace function public.decide_route_proposal')
  );
  assert.match(fn, /v_authority := coalesce\(p_playback_authority_user_id, p_actor_id\)/);
  assert.match(fn, /playback_authority_user_id = v_authority/);
  assert.doesNotMatch(fn, /playback_authority_user_id = v_session\.creator_id/);
  assert.doesNotMatch(fn, /Host is ALWAYS authoritative/);
  assert.match(fn, /v_legacy_hash/); // pre-migration event retries stay idempotent
  assert.match(fn, /from public\.session_participants sp/);
});

test('migration: decide/destination RPCs roster-checked, service_role only', () => {
  for (const name of ['decide_route_proposal', 'update_session_destination']) {
    const start = migration.indexOf(`create or replace function public.${name}`);
    const fn = migration.slice(start, start + 4000);
    assert.match(fn, /from public\.session_participants sp/, name);
    assert.match(migration, new RegExp(`grant execute on function public\\.${name}\\([^)]*\\) to service_role`));
  }
});

// ── Backend contract ──────────────────────────────────────────

test('backend: join goes through RPC with honest 503, no non-atomic claim', () => {
  assert.match(sessionsTs, /supabase\.rpc\(\s*'join_session_by_code'/);
  assert.match(sessionsTs, /code: 'MIGRATION_PENDING'/);
  assert.doesNotMatch(sessionsTs, /\.is\('partner_id', null\)/); // old conditional claim gone
  assert.match(sessionsTs, /case 'SESSION_FULL':\s+res\.status\(409\)/);
  assert.match(sessionsTs, /rejoined: Boolean\(rpcRes\.rejoined\)/);
  assert.match(sessionsTs, /participants,/);
});

test('backend: create validates maxParticipants, inserts host row, rolls back on failure', () => {
  assert.match(sessionsTs, /parseMaxParticipants\(/);
  assert.match(sessionsTs, /max_participants: maxParticipants\.value/);
  assert.match(sessionsTs, /from\('session_participants'\)\s+\.insert\(\{\s+session_id: session\.id,\s+user_id: userId,\s+role: 'host',\s+color_index: 0,/);
  assert.match(sessionsTs, /await supabase\.from\('sessions'\)\.delete\(\)\.eq\('id', session\.id\)/);
});

test('backend: GET + heartbeat return roster and preserve legacy fields', () => {
  assert.ok((sessionsTs.match(/participants,/g) || []).length >= 3); // create/join/get/heartbeat shapes
  assert.ok((sessionsTs.match(/maxParticipants: (session\.max_participants \?\? 2|rpcRes\.maxParticipants|session\.max_participants)/g) || []).length >= 3);
  assert.match(sessionsTs, /touchParticipantLastSeen\(session, userId, nowIso\)/);
  assert.match(sessionsTs, /legacyPartnerFields\(participants, userId, session\.status\)/);
  // GET legacy partnerId stays the mirrored first joiner (old app derives from it).
  assert.match(sessionsTs, /partnerId: session\.partner_id,/);
});

test('backend: participant checks centralised through isSessionParticipant', () => {
  const uses = (sessionsTs.match(/isSessionParticipant\(/g) || []).length;
  // Phase 2: end/leave/lock/rotate participant checks moved into
  // their atomic RPCs, so one backend call site fewer.
  assert.ok(uses >= 8, `expected >=8 centralised checks, found ${uses}`);
  assert.doesNotMatch(sessionsTs, /session\.creator_id !== userId && session\.partner_id !== userId/);
  assert.match(participantsSvc, /export async function fetchRoster/);
  assert.match(participantsSvc, /export async function isSessionParticipant/);
  assert.match(participantsSvc, /export async function touchParticipantLastSeen/);
});

test('backend: music authority is selector/lease holder, not creator', () => {
  assert.doesNotMatch(sessionsTs, /playbackAuthorityUserId = session\.creator_id/);
  assert.doesNotMatch(sessionsTs, /Creator is ALWAYS authoritative/);
  assert.match(sessionsTs, /resolveMusicAuthority\(\{/);
  assert.match(sessionsTs, /p_playback_authority_user_id: playbackAuthorityUserId/);
});

// ── IDOR harness coverage ─────────────────────────────────────

test('idor harness covers participants table, join RPC, full/rejoin', () => {
  for (const needle of [
    'session_participants',
    'join_session_by_code',
    'SESSION_FULL',
    'rejoined',
    'maxParticipants 6 rejected',
    'snapshot authority is the selector',
    'insert outsider C into session_participants',
    'roster unchanged after direct attacks',
  ]) {
    assert.ok(idorRun.includes(needle), `idor run.js missing: ${needle}`);
  }
});
