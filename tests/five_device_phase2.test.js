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

const P = loadTsModule('backend/src/lib/participants.ts');
const R = loadTsModule('backend/src/lib/sessionRateLimit.ts');
const migration = readSrc('supabase/migrations/20261227_session_participants_phase2.sql');
const sessionsTs = readSrc('backend/src/routes/sessions.ts');
const rateLimitTs = readSrc('backend/src/middleware/rateLimit.ts');
const idorRun = readSrc('scripts/idor-test/run.js');
const idorReadme = readSrc('scripts/idor-test/README.md');

const HOST = '11111111-1111-4111-8111-111111111111';
const M1 = '22222222-2222-4222-8222-222222222222';
const M2 = '33333333-3333-4333-8333-333333333333';
const M3 = '44444444-4444-4444-8444-444444444444';

function roster5() {
  return P.normalizeRoster([
    { userId: HOST, displayName: 'Ana', role: 'host', colorIndex: 0, joinedAt: '2026-12-27T10:00:00Z' },
    { userId: M1, displayName: 'Ben', role: 'member', colorIndex: 1, joinedAt: '2026-12-27T10:01:00Z' },
    { userId: M2, displayName: 'Cid', role: 'member', colorIndex: 2, joinedAt: '2026-12-27T10:02:00Z' },
    { userId: M3, displayName: 'Dee', role: 'member', colorIndex: 3, joinedAt: '2026-12-27T10:03:00Z' },
  ]);
}

// ── Old-app group capability gate ─────────────────────────────

test('supportsGroupSessions: capability array or boolean alias only', () => {
  assert.equal(P.GROUP_SESSIONS_CAPABILITY, 'group_sessions_v1');
  assert.equal(P.supportsGroupSessions({ clientCapabilities: ['group_sessions_v1'] }), true);
  assert.equal(P.supportsGroupSessions({ clientCapabilities: ['other', 'group_sessions_v1'] }), true);
  assert.equal(P.supportsGroupSessions({ supportsGroupSessions: true }), true);
  // Absent (every old app), wrong values, bare version: not proof.
  assert.equal(P.supportsGroupSessions({ displayName: 'Ana', code: 'ABC123' }), false);
  assert.equal(P.supportsGroupSessions({}), false);
  assert.equal(P.supportsGroupSessions(undefined), false);
  assert.equal(P.supportsGroupSessions(null), false);
  assert.equal(P.supportsGroupSessions({ clientCapabilities: 'group_sessions_v1' }), false);
  assert.equal(P.supportsGroupSessions({ clientCapabilities: ['group_sessions_v2'] }), false);
  assert.equal(P.supportsGroupSessions({ supportsGroupSessions: 'true' }), false);
  assert.equal(P.supportsGroupSessions({ appVersion: '9.9.9', clientVersion: '9.9.9' }), false);
});

test('groupCapabilityRefusal: old app blocked only from >2 sessions', () => {
  assert.equal(P.groupCapabilityRefusal({ maxParticipants: 2, supportsGroup: false }), null);
  assert.equal(P.groupCapabilityRefusal({ maxParticipants: 3, supportsGroup: false }), 'UPDATE_REQUIRED');
  assert.equal(P.groupCapabilityRefusal({ maxParticipants: 5, supportsGroup: false }), 'UPDATE_REQUIRED');
  assert.equal(P.groupCapabilityRefusal({ maxParticipants: 5, supportsGroup: true }), null);
  assert.equal(P.groupCapabilityRefusal({ maxParticipants: 2, supportsGroup: true }), null);
});

// ── Host succession / end rights / lock body ──────────────────

test('pickHostSuccessor is longest-present remaining member', () => {
  const roster = roster5();
  assert.equal(P.pickHostSuccessor(roster, HOST).userId, M1);
  assert.equal(P.pickHostSuccessor(roster, M1).userId, HOST);
  assert.equal(P.pickHostSuccessor([roster[0]], HOST), null);
  assert.equal(P.pickHostSuccessor([], HOST), null);
  // Unsorted input still yields join order.
  const shuffled = [roster[3], roster[1], roster[2]];
  assert.equal(P.pickHostSuccessor(shuffled, M3).userId, M1);
});

test('isSessionHost: roster role or creator mirror', () => {
  const roster = roster5();
  assert.equal(P.isSessionHost(roster, HOST), true);
  assert.equal(P.isSessionHost(roster, M1), false);
  assert.equal(P.isSessionHost([], HOST, HOST), true);
  assert.equal(P.isSessionHost(roster, M1, HOST), false);
});

test('canEndForAll: host-only in groups, either participant in legacy 2', () => {
  assert.equal(P.canEndForAll({ maxParticipants: 5, isParticipant: true, isHost: true }), true);
  assert.equal(P.canEndForAll({ maxParticipants: 5, isParticipant: true, isHost: false }), false);
  assert.equal(P.canEndForAll({ maxParticipants: 3, isParticipant: true, isHost: false }), false);
  assert.equal(P.canEndForAll({ maxParticipants: 2, isParticipant: true, isHost: false }), true);
  assert.equal(P.canEndForAll({ maxParticipants: 2, isParticipant: true, isHost: true }), true);
  assert.equal(P.canEndForAll({ maxParticipants: 2, isParticipant: false, isHost: false }), false);
  assert.equal(P.canEndForAll({ maxParticipants: 5, isParticipant: false, isHost: true }), false);
});

test('parseJoinLockBody requires a strict boolean', () => {
  assert.deepEqual(P.parseJoinLockBody({ locked: true }), { ok: true, locked: true });
  assert.deepEqual(P.parseJoinLockBody({ locked: false }), { ok: true, locked: false });
  for (const bad of [{}, { locked: 'true' }, { locked: 1 }, null, undefined, [], 'x']) {
    assert.equal(P.parseJoinLockBody(bad).ok, false, JSON.stringify(bad));
  }
});

test('isMigrationMissingError recognises Phase 2 RPCs/column', () => {
  for (const name of ['leave_session', 'end_session_for_all', 'set_joins_locked',
    'rotate_session_code', 'joins_locked']) {
    assert.equal(P.isMigrationMissingError({
      message: `Could not find the function public.${name} in the schema cache`,
    }), true, name);
  }
  assert.equal(P.isMigrationMissingError({ message: 'leave_session exploded' }), false);
});

// ── Rate buckets ──────────────────────────────────────────────

test('join limiter bumped to 30/min/IP for group joins on one NAT', () => {
  assert.equal(R.JOIN_ATTEMPTS_PER_MINUTE, 30);
  assert.match(rateLimitTs, /max: JOIN_ATTEMPTS_PER_MINUTE/);
  assert.match(rateLimitTs, /keyGenerator: \(req\) => ipKey\(req\)/);
});

test('per-session action bucket: 120/min keyed by session id', () => {
  assert.deepEqual({ ...R.SESSION_ACTION_RATE }, { windowMs: 60000, max: 120 });
  assert.equal(R.sessionActionKey({ sessionId: 's1', userId: 'u1', ip: '1.2.3.4' }), 'session:s1');
  assert.equal(R.sessionActionKey({ userId: 'u1', ip: '1.2.3.4' }), 'user:u1');
  assert.equal(R.sessionActionKey({ ip: '1.2.3.4' }), 'ip:1.2.3.4');
  assert.equal(R.sessionActionKey({}), 'ip:unknown');
  assert.equal(R.sessionActionKey({ sessionId: 42, userId: 'u1' }), 'user:u1');
  assert.match(rateLimitTs, /export const sessionActionLimiter/);
  assert.match(rateLimitTs, /sessionActionKey\(\{ sessionId: req\.params\?\.id/);
});

test('sessionActionLimiter mounts on mutating routes, not heartbeat/reads', () => {
  const mounts = (sessionsTs.match(/sessionActionLimiter,/g) || []).length;
  // decision, music-state POST, destination, route-proposal,
  // proposal decision (+1 import).
  assert.equal(mounts, 6);
  // end, leave, join-lock, rotate: per-member bucket (+1 import).
  assert.equal((sessionsTs.match(/sessionSafetyLimiter,/g) || []).length, 5);
  const heartbeat = sessionsTs.slice(
    sessionsTs.indexOf("'/:id/heartbeat'"),
    sessionsTs.indexOf("'/:id/heartbeat'") + 200
  );
  assert.doesNotMatch(heartbeat, /sessionActionLimiter/);
});

// ── Migration contract ────────────────────────────────────────

test('migration: joins_locked defaults false, not null, idempotent', () => {
  assert.match(migration, /add column if not exists joins_locked boolean not null default false/);
  assert.match(migration, /update public\.sessions set joins_locked = false where joins_locked is null/);
  assert.match(migration, /alter table public\.sessions alter column joins_locked set not null/);
});

test('migration: join v2 gates old apps + lock, rejoin bypasses both, no-leak refusals', () => {
  assert.match(migration, /drop function if exists public\.join_session_by_code\(text, uuid, text\)/);
  const fn = migration.slice(
    migration.indexOf('create or replace function public.join_session_by_code'),
    migration.indexOf('comment on function public.join_session_by_code')
  );
  assert.match(fn, /p_supports_group boolean default false/);
  assert.match(fn, /v_session\.max_participants > 2\s+and coalesce\(p_supports_group, false\) is not true/);
  assert.match(fn, /'UPDATE_REQUIRED'/);
  assert.match(fn, /if v_session\.joins_locked then\s+return jsonb_build_object\('success', false, 'code', 'JOINS_LOCKED'\)/);
  // Rejoin branch precedes the lock gate; update gate precedes rejoin.
  assert.ok(fn.indexOf("'UPDATE_REQUIRED'") < fn.indexOf("'rejoined', true"));
  assert.ok(fn.indexOf("'rejoined', true") < fn.indexOf("'JOINS_LOCKED'"));
  assert.match(fn, /'hostId', v_session\.creator_id/);
  assert.match(fn, /'joinsLocked', v_session\.joins_locked/);
  for (const m of fn.matchAll(/return jsonb_build_object\('success', false[^;]*;/g)) {
    assert.doesNotMatch(m[0], /sessionId|destination|participants|maxParticipants/);
  }
  assert.match(migration, /revoke execute on function public\.join_session_by_code\(text, uuid, text, boolean\)\s+from public, anon, authenticated/);
  assert.match(migration, /grant execute on function public\.join_session_by_code\(text, uuid, text, boolean\)\s+to service_role/);
});

test('migration: leave deletes own rows, transfers host, ends when last, mirror recomputed', () => {
  const fn = migration.slice(
    migration.indexOf('create or replace function public.leave_session'),
    migration.indexOf('comment on function public.leave_session')
  );
  assert.match(fn, /for update/);
  assert.match(fn, /'NOT_PARTICIPANT'/);
  assert.match(fn, /delete from public\.session_locations\s+where session_id = p_session_id and user_id = p_user_id/);
  assert.match(fn, /delete from public\.session_participants\s+where session_id = p_session_id and user_id = p_user_id/);
  // Successor = longest-present remaining; role host + colour 0 + creator mirror.
  assert.match(fn, /order by joined_at, color_index\s+limit 1/);
  assert.match(fn, /set role = 'host', color_index = 0/);
  assert.match(fn, /set creator_id = v_host_id/);
  assert.match(fn, /set partner_id = v_mirror\.user_id/);
  assert.match(fn, /'hostTransferred', v_was_host/);
  assert.match(fn, /'newHostId', case when v_was_host then v_host_id else null end/);
  // Last member ends it; music authority + proposals cleaned up.
  assert.match(fn, /if v_remaining = 0 then/);
  assert.match(fn, /termination_reason = 'user_ended'/);
  assert.match(fn, /update public\.session_music_state\s+set playback_authority_user_id = v_host_id/);
  assert.match(fn, /update public\.session_route_proposals\s+set status = 'expired'/);
  assert.match(migration, /grant execute on function public\.leave_session\(uuid, uuid\)\s+to service_role/);
});

test('migration: end-for-all host-only in groups, either participant at 2', () => {
  const fn = migration.slice(
    migration.indexOf('create or replace function public.end_session_for_all'),
    migration.indexOf('comment on function public.end_session_for_all')
  );
  assert.match(fn, /if v_session\.max_participants > 2 and not v_is_host then\s+return jsonb_build_object\('success', false, 'code', 'NOT_HOST'\)/);
  assert.match(fn, /delete from public\.session_locations where session_id = p_session_id/);
  assert.match(fn, /'alreadyEnded', true/);
  assert.match(migration, /grant execute on function public\.end_session_for_all\(uuid, uuid\)\s+to service_role/);
});

test('migration: lock + rotate host-only, rotate unique across non-ended, lock state kept', () => {
  const lock = migration.slice(
    migration.indexOf('create or replace function public.set_joins_locked'),
    migration.indexOf('comment on function public.set_joins_locked')
  );
  assert.match(lock, /'NOT_HOST'/);
  assert.match(lock, /'SESSION_ENDED'/);
  assert.match(lock, /set joins_locked = p_locked/);

  const rotate = migration.slice(
    migration.indexOf('create or replace function public.rotate_session_code'),
    migration.indexOf('comment on function public.rotate_session_code')
  );
  assert.match(rotate, /'NOT_HOST'/);
  assert.match(rotate, /pg_advisory_xact_lock\(hashtext\('session_code:' \|\| v_code\)\)/);
  assert.match(rotate, /s\.status <> 'ended'/);
  assert.match(rotate, /'CODE_TAKEN'/);
  assert.doesNotMatch(rotate, /set joins_locked/); // rotation never flips the lock
  for (const sig of ['set_joins_locked\\(uuid, uuid, boolean\\)', 'rotate_session_code\\(uuid, uuid, text\\)']) {
    assert.match(migration, new RegExp(`revoke execute on function public\\.${sig}\\s+from public, anon, authenticated`));
    assert.match(migration, new RegExp(`grant execute on function public\\.${sig}\\s+to service_role`));
  }
});

// ── Backend contract ──────────────────────────────────────────

test('backend: create + join enforce capability, join passes signal to RPC', () => {
  assert.match(sessionsTs, /groupCapabilityRefusal\(\{/);
  assert.match(sessionsTs, /supportsGroup: supportsGroupSessions\(req\.body\)/);
  assert.match(sessionsTs, /p_supports_group: supportsGroupSessions\(req\.body\)/);
  assert.match(sessionsTs, /case 'UPDATE_REQUIRED':[\s\S]*?res\.status\(426\)/);
  assert.match(sessionsTs, /case 'JOINS_LOCKED':[\s\S]*?res\.status\(403\)/);
  // UPDATE_REQUIRED body carries no session data.
  const upd = sessionsTs.slice(sessionsTs.indexOf("case 'UPDATE_REQUIRED':"));
  assert.doesNotMatch(upd.slice(0, 300), /sessionId:|destinationName:|participants:/);
});

test('backend: leave/end/lock/rotate routes via RPCs with roster responses', () => {
  for (const [route, rpc] of [
    ["'/:id/leave'", "'leave_session'"],
    ["'/:id/end'", "'end_session_for_all'"],
    ["'/:id/join-lock'", "'set_joins_locked'"],
    ["'/:id/code/rotate'", "'rotate_session_code'"],
  ]) {
    assert.ok(sessionsTs.includes(route), `missing route ${route}`);
    assert.ok(sessionsTs.includes(rpc), `missing rpc ${rpc}`);
  }
  assert.match(sessionsTs, /hostTransferred: Boolean\(rpcRes\.hostTransferred\)/);
  assert.match(sessionsTs, /newHostId: rpcRes\.newHostId \?\? null/);
  assert.match(sessionsTs, /leftUserId: rpcRes\.leftUserId/);
  assert.match(sessionsTs, /message: rpcRes\.alreadyEnded \? 'Session already ended' : 'Session ended'/);
  assert.match(sessionsTs, /parseJoinLockBody\(req\.body\)/);
  assert.match(sessionsTs, /if \(rpcRes\.code === 'CODE_TAKEN'\) continue;/);
  assert.match(sessionsTs, /case 'NOT_HOST':[\s\S]*?code: 'NOT_HOST'/);
  // decision end_now goes through the same end RPC (no bypass).
  const decision = sessionsTs.slice(
    sessionsTs.indexOf("'/:id/decision'"),
    sessionsTs.indexOf("'/:id/end'")
  );
  assert.match(decision, /'end_session_for_all'/);
});

test('backend: GET/heartbeat/create/join expose hostId + joinsLocked', () => {
  assert.ok((sessionsTs.match(/hostId:/g) || []).length >= 6);
  assert.ok((sessionsTs.match(/joinsLocked:/g) || []).length >= 6);
  assert.match(sessionsTs, /max_participants, joins_locked, created_at/);
  assert.match(sessionsTs, /max_participants, joins_locked, status/);
});

test('backend: unique codes checked across every session, ended included', () => {
  assert.match(sessionsTs, /\.eq\('code', code\)\s+\.limit\(1\)/);
});

// ── IDOR harness coverage ─────────────────────────────────────

test('idor harness covers Phase 2 group flow', () => {
  for (const needle of [
    'UPDATE_REQUIRED',
    'JOINS_LOCKED',
    'NOT_HOST',
    'hostTransferred',
    'newHostId',
    '/leave',
    '/join-lock',
    '/code/rotate',
    'leave_session',
    'end_session_for_all',
    'set_joins_locked',
    'rotate_session_code',
    'group_sessions_v1',
  ]) {
    assert.ok(idorRun.includes(needle), `idor run.js missing: ${needle}`);
  }
  assert.ok(idorReadme.includes('20261227_session_participants_phase2.sql'));
});
