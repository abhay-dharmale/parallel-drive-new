import { execFile } from 'child_process';

const PSQL_PATH = process.env.PSQL_PATH || (process.platform === 'win32' ? 'C:\\Program Files\\PostgreSQL\\14\\bin\\psql.exe' : 'psql');
const DB_NAME = process.env.TEST_DB || 'parallel_drive_test_isolated';
const DB_USER = process.env.PGUSER || process.env.TEST_DB_USER || 'postgres';
const DB_PASS = process.env.PGPASSWORD || process.env.TEST_DB_PASS || '';

interface PsqlResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

function runPsql(sql: string): Promise<PsqlResult> {
  return new Promise((resolve) => {
    execFile(
      PSQL_PATH,
      ['-U', DB_USER, '-d', DB_NAME, '-t', '-A', '-c', sql],
      {
        env: {
          ...process.env,
          PGPASSWORD: DB_PASS,
        },
      },
      (error, stdout, stderr) => {
        resolve({
          stdout: stdout.trim(),
          stderr: stderr.trim(),
          exitCode: error ? (error.code as unknown as number) || 1 : 0,
        });
      }
    );
  });
}

const USER_HOST = '11111111-1111-1111-1111-111111111111';
const USER_PARTNER = '22222222-2222-2222-2222-222222222222';
const USER_STRANGER = '33333333-3333-3333-3333-333333333333';
const SESSION_1 = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const SESSION_2 = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

async function setupSeedData(): Promise<void> {
  const seedSql = `
    -- Clean existing test rows
    DELETE FROM public.session_music_events WHERE session_id IN ('${SESSION_1}', '${SESSION_2}');
    DELETE FROM public.session_music_state WHERE session_id IN ('${SESSION_1}', '${SESSION_2}');
    DELETE FROM public.session_route_proposals WHERE session_id IN ('${SESSION_1}', '${SESSION_2}');
    DELETE FROM public.sessions WHERE id IN ('${SESSION_1}', '${SESSION_2}');
    DELETE FROM public.users WHERE id IN ('${USER_HOST}', '${USER_PARTNER}', '${USER_STRANGER}');
    DELETE FROM auth.users WHERE id IN ('${USER_HOST}', '${USER_PARTNER}', '${USER_STRANGER}');

    -- Insert auth users
    INSERT INTO auth.users (id, email) VALUES
      ('${USER_HOST}', 'host@test.com'),
      ('${USER_PARTNER}', 'partner@test.com'),
      ('${USER_STRANGER}', 'stranger@test.com');

    -- Insert public users
    INSERT INTO public.users (id, display_name) VALUES
      ('${USER_HOST}', 'Host User'),
      ('${USER_PARTNER}', 'Partner User'),
      ('${USER_STRANGER}', 'Stranger User');

    -- Insert active test session
    INSERT INTO public.sessions (id, code, creator_id, partner_id, status, destination_version, destination_name) VALUES
      ('${SESSION_1}', 'TESTS1', '${USER_HOST}', '${USER_PARTNER}', 'active', 0, 'Initial Destination');
  `;
  const res = await runPsql(seedSql);
  if (res.exitCode !== 0) {
    throw new Error(`Failed to seed test data: ${res.stderr}`);
  }
}

async function main() {
  console.log('================================================================');
  console.log('PARALLEL DRIVE — REAL POSTGRESQL CONCURRENCY & INTEGRATION SUITE');
  console.log(`Target: PostgreSQL on localhost:5432, database: ${DB_NAME}`);
  console.log('================================================================\n');

  await setupSeedData();
  console.log('✓ Test environment initialized and seeded successfully.\n');

  let passedCount = 0;
  let failedCount = 0;

  function recordResult(testNum: number, name: string, passed: boolean, details?: string) {
    if (passed) {
      passedCount++;
      console.log(`  ✓ [PostgreSQL Integration] Case ${testNum}: ${name}`);
      if (details) console.log(`      Details: ${details}`);
    } else {
      failedCount++;
      console.error(`  ✗ [PostgreSQL Integration] Case ${testNum}: ${name}`);
      if (details) console.error(`      Failure details: ${details}`);
    }
  }

  // ─────────────────────────────────────────────────────────────
  // Case 1: Two concurrent initial writes to the same session
  // Both call save_music_state with expected_revision := 0 simultaneously
  // Expected: 1 winner (revision 1), 1 deterministic REVISION_CONFLICT (zero 23505 duplicate key errors)
  // ─────────────────────────────────────────────────────────────
  {
    const sqlWriteA = `SELECT public.save_music_state(
      '${SESSION_1}', '${USER_HOST}', 0, 'ev-init-a', 'song-alpha',
      '{"title":"Song Alpha","artist":"Artist A","durationMs":180000}'::jsonb,
      '${USER_HOST}', '${USER_HOST}', 0, true, NULL
    );`;

    const sqlWriteB = `SELECT public.save_music_state(
      '${SESSION_1}', '${USER_PARTNER}', 0, 'ev-init-b', 'song-beta',
      '{"title":"Song Beta","artist":"Artist B","durationMs":210000}'::jsonb,
      '${USER_HOST}', '${USER_PARTNER}', 0, true, NULL
    );`;

    const [resA, resB] = await Promise.all([runPsql(sqlWriteA), runPsql(sqlWriteB)]);

    const parsedA = JSON.parse(resA.stdout || '{}');
    const parsedB = JSON.parse(resB.stdout || '{}');

    const oneSucceeded = (parsedA.success === true && parsedB.success === false) ||
                         (parsedB.success === true && parsedA.success === false);
    const loserGotConflict = (parsedA.code === 'REVISION_CONFLICT' || parsedB.code === 'REVISION_CONFLICT');
    const noDuplicateKeyError = !resA.stderr.includes('23505') && !resB.stderr.includes('23505');

    recordResult(
      1,
      'Two concurrent initial writes serialize cleanly; loser gets deterministic REVISION_CONFLICT without 23505',
      oneSucceeded && loserGotConflict && noDuplicateKeyError,
      `Winner: ${parsedA.success ? 'A (ev-init-a)' : 'B (ev-init-b)'}, Loser code: ${parsedA.success ? parsedB.code : parsedA.code}`
    );
  }

  // ─────────────────────────────────────────────────────────────
  // Case 1B: Two concurrent writes submitting the exact SAME event ID and SAME payload
  // Both call save_music_state with event_id := 'ev-conc-same' simultaneously
  // Expected: 1 applies change (idempotent: false), 1 returns idempotent snapshot (idempotent: true), zero 23505
  // ─────────────────────────────────────────────────────────────
  {
    // First, let's create a fresh test session SESSION_2 to have a clean slate for concurrent same-event test
    await runPsql(`
      INSERT INTO public.sessions (id, code, creator_id, partner_id, status, destination_version, destination_name)
      VALUES ('${SESSION_2}', 'TESTS2', '${USER_HOST}', '${USER_PARTNER}', 'active', 0, 'Dest 2')
      ON CONFLICT (id) DO NOTHING;
      DELETE FROM public.session_music_events WHERE session_id = '${SESSION_2}';
      DELETE FROM public.session_music_state WHERE session_id = '${SESSION_2}';
    `);

    const sqlSameA = `SELECT public.save_music_state(
      '${SESSION_2}', '${USER_HOST}', 0, 'ev-conc-same', 'song-same',
      '{"title":"Song Same","durationMs":150000}'::jsonb,
      '${USER_HOST}', '${USER_HOST}', 0, true, NULL
    );`;

    const sqlSameB = `SELECT public.save_music_state(
      '${SESSION_2}', '${USER_PARTNER}', 0, 'ev-conc-same', 'song-same',
      '{"title":"Song Same","durationMs":150000}'::jsonb,
      '${USER_HOST}', '${USER_HOST}', 0, true, NULL
    );`;

    const [resA, resB] = await Promise.all([runPsql(sqlSameA), runPsql(sqlSameB)]);
    const parsedA = JSON.parse(resA.stdout || '{}');
    const parsedB = JSON.parse(resB.stdout || '{}');

    const bothSucceeded = parsedA.success === true && parsedB.success === true;
    const exactlyOneIdempotent = (parsedA.idempotent === true && !parsedB.idempotent) ||
                                 (parsedB.idempotent === true && !parsedA.idempotent);
    const bothSameRevision = parsedA.state?.revision === 1 && parsedB.state?.revision === 1;
    const noDuplicateKeyError = !resA.stderr.includes('23505') && !resB.stderr.includes('23505');

    recordResult(
      101,
      'Two concurrent requests with SAME event ID and SAME payload: one applies, second returns idempotent snapshot, 0 errors',
      bothSucceeded && exactlyOneIdempotent && bothSameRevision && noDuplicateKeyError,
      `A: idempotent=${parsedA.idempotent}, rev=${parsedA.state?.revision}; B: idempotent=${parsedB.idempotent}, rev=${parsedB.state?.revision}`
    );
  }

  // ─────────────────────────────────────────────────────────────
  // Case 1C: Two concurrent writes submitting the SAME event ID with CONFLICTING payloads
  // Process A sends song-conflict-A, Process B sends song-conflict-B
  // Expected: 1 succeeds (applies event), 1 receives IDEMPOTENCY_KEY_REUSE, zero 23505
  // ─────────────────────────────────────────────────────────────
  {
    const sqlConflictA = `SELECT public.save_music_state(
      '${SESSION_2}', '${USER_HOST}', 1, 'ev-conc-conflict', 'song-conflict-A',
      '{"title":"Conflict Alpha","durationMs":100000}'::jsonb,
      '${USER_HOST}', '${USER_HOST}', 1000, true, NULL
    );`;

    const sqlConflictB = `SELECT public.save_music_state(
      '${SESSION_2}', '${USER_PARTNER}', 1, 'ev-conc-conflict', 'song-conflict-B',
      '{"title":"Conflict Beta","durationMs":200000}'::jsonb,
      '${USER_HOST}', '${USER_PARTNER}', 2000, true, NULL
    );`;

    const [resA, resB] = await Promise.all([runPsql(sqlConflictA), runPsql(sqlConflictB)]);
    const parsedA = JSON.parse(resA.stdout || '{}');
    const parsedB = JSON.parse(resB.stdout || '{}');

    const oneSucceeded = (parsedA.success === true && parsedB.success === false) ||
                         (parsedB.success === true && parsedA.success === false);
    const loserGotKeyReuse = (parsedA.code === 'IDEMPOTENCY_KEY_REUSE' || parsedB.code === 'IDEMPOTENCY_KEY_REUSE');
    const noDuplicateKeyError = !resA.stderr.includes('23505') && !resB.stderr.includes('23505');

    recordResult(
      102,
      'Two concurrent requests with SAME event ID but CONFLICTING payloads: winner commits, loser gets IDEMPOTENCY_KEY_REUSE',
      oneSucceeded && loserGotKeyReuse && noDuplicateKeyError,
      `Winner: ${parsedA.success ? 'A' : 'B'}, Loser code: ${parsedA.success ? parsedB.code : parsedA.code}`
    );
  }

  // ─────────────────────────────────────────────────────────────
  // Case 1D: Failed transaction leaves NO orphan record in session_music_events
  // An unauthorized actor attempts a write which raises 42501 exception.
  // Transaction rolls back; no row for 'ev-unauth-orphan' can exist in session_music_events.
  // ─────────────────────────────────────────────────────────────
  {
    const orphanEventId = 'ev-unauth-orphan';
    const sqlUnauthorized = `SELECT public.save_music_state(
      '${SESSION_2}', '${USER_STRANGER}', 1, '${orphanEventId}', 'song-x',
      '{}'::jsonb, '${USER_STRANGER}', '${USER_STRANGER}', 0, true, NULL
    );`;
    await runPsql(sqlUnauthorized);

    const countRes = await runPsql(`SELECT count(*) FROM public.session_music_events WHERE event_id = '${orphanEventId}';`);
    const count = parseInt(countRes.stdout.trim(), 10);
    recordResult(
      103,
      'Failed/aborted transaction leaves zero orphan records in session_music_events',
      count === 0,
      `Orphan record count = ${count}`
    );
  }

  // ─────────────────────────────────────────────────────────────
  // Case 2: Stale expected-revision rejection
  // Database row is now at revision 1. Client calls with expected_revision := 0
  // Expected: REVISION_CONFLICT with current_revision: 1
  // ─────────────────────────────────────────────────────────────
  {
    const sqlStale = `SELECT public.save_music_state(
      '${SESSION_1}', '${USER_HOST}', 0, 'ev-stale-0', 'song-gamma',
      '{"title":"Song Gamma","durationMs":120000}'::jsonb,
      '${USER_HOST}', '${USER_HOST}', 5000, true, NULL
    );`;
    const res = await runPsql(sqlStale);
    const parsed = JSON.parse(res.stdout || '{}');
    const currentRev = parsed.currentRevision ?? parsed.current_revision;
    const passed = parsed.success === false && parsed.code === 'REVISION_CONFLICT' && currentRev === 1;
    recordResult(2, 'Stale expected-revision (0 vs 1) rejected with REVISION_CONFLICT', passed, `Returned: ${res.stdout}`);
  }

  // ─────────────────────────────────────────────────────────────
  // Case 3: Duplicate event submission (idempotency)
  // Re-submit the winning initial event with exact same payload
  // Expected: success: true, idempotent: true
  // ─────────────────────────────────────────────────────────────
  {
    // Retrieve the committed event_id from session_music_state
    const queryCurrent = `SELECT event_id FROM public.session_music_state WHERE session_id = '${SESSION_1}';`;
    const curRes = await runPsql(queryCurrent);
    const winningEventId = curRes.stdout.trim();

    const sqlIdempotent = `SELECT public.save_music_state(
      '${SESSION_1}', '${USER_HOST}', 1, '${winningEventId}',
      '${winningEventId === 'ev-init-a' ? 'song-alpha' : 'song-beta'}',
      '{"title":"${winningEventId === 'ev-init-a' ? 'Song Alpha' : 'Song Beta'}","artist":"${winningEventId === 'ev-init-a' ? 'Artist A' : 'Artist B'}","durationMs":${winningEventId === 'ev-init-a' ? 180000 : 210000}}'::jsonb,
      '${USER_HOST}', '${winningEventId === 'ev-init-a' ? USER_HOST : USER_PARTNER}', 0, true, NULL
    );`;

    const res = await runPsql(sqlIdempotent);
    const parsed = JSON.parse(res.stdout || '{}');
    const passed = parsed.success === true && parsed.idempotent === true && parsed.state.revision === 1;
    recordResult(3, 'Duplicate event submission returns success: true and idempotent: true', passed, `idempotent=${parsed.idempotent}, revision=${parsed.state?.revision}`);
  }

  // ─────────────────────────────────────────────────────────────
  // Case 4: Duplicate event submission after newer events committed
  // Advance state to revision 2 with ev-step-2, then revision 3 with ev-step-3.
  // Then replay the original initial event.
  // Expected: returns snapshot of original revision 1, while DB remains at revision 3.
  // ─────────────────────────────────────────────────────────────
  {
    // Advance to rev 2
    await runPsql(`SELECT public.save_music_state(
      '${SESSION_1}', '${USER_HOST}', 1, 'ev-step-2', 'song-2',
      '{"title":"Song 2","durationMs":200000}'::jsonb,
      '${USER_HOST}', '${USER_HOST}', 10000, true, NULL
    );`);

    // Advance to rev 3
    await runPsql(`SELECT public.save_music_state(
      '${SESSION_1}', '${USER_HOST}', 2, 'ev-step-3', 'song-3',
      '{"title":"Song 3","durationMs":250000}'::jsonb,
      '${USER_HOST}', '${USER_HOST}', 20000, true, NULL
    );`);

    // Check DB is indeed at rev 3
    const dbRevRes = await runPsql(`SELECT revision FROM public.session_music_state WHERE session_id = '${SESSION_1}';`);
    const currentDbRev = parseInt(dbRevRes.stdout.trim(), 10);

    // Replay initial winning event
    const curRes = await runPsql(`SELECT event_id FROM public.session_music_events WHERE session_id = '${SESSION_1}' AND revision = 1;`);
    const initEventId = curRes.stdout.trim();

    const replaySql = `SELECT public.save_music_state(
      '${SESSION_1}', '${USER_HOST}', 3, '${initEventId}',
      '${initEventId === 'ev-init-a' ? 'song-alpha' : 'song-beta'}',
      '{"title":"${initEventId === 'ev-init-a' ? 'Song Alpha' : 'Song Beta'}","artist":"${initEventId === 'ev-init-a' ? 'Artist A' : 'Artist B'}","durationMs":${initEventId === 'ev-init-a' ? 180000 : 210000}}'::jsonb,
      '${USER_HOST}', '${initEventId === 'ev-init-a' ? USER_HOST : USER_PARTNER}', 0, true, NULL
    );`;

    const res = await runPsql(replaySql);
    const parsed = JSON.parse(res.stdout || '{}');

    // DB must still be 3
    const finalDbRevRes = await runPsql(`SELECT revision FROM public.session_music_state WHERE session_id = '${SESSION_1}';`);
    const finalDbRev = parseInt(finalDbRevRes.stdout.trim(), 10);

    const passed = currentDbRev === 3 &&
                   finalDbRev === 3 &&
                   parsed.success === true &&
                   parsed.idempotent === true &&
                   parsed.state.revision === 1;

    recordResult(4, 'Replaying historical event returns original revision snapshot while DB state stays at latest revision', passed, `Returned snapshot rev=${parsed.state?.revision}, Database rev=${finalDbRev}`);
  }

  // ─────────────────────────────────────────────────────────────
  // Case 5: Event ID reuse with conflicting payload
  // Re-use 'ev-step-3' with conflicting song or duration
  // Expected: IDEMPOTENCY_KEY_REUSE
  // ─────────────────────────────────────────────────────────────
  {
    const conflictSql = `SELECT public.save_music_state(
      '${SESSION_1}', '${USER_HOST}', 3, 'ev-step-3', 'song-CONFLICTING-DIFFERENT',
      '{"title":"Conflicting Song Title","durationMs":999999}'::jsonb,
      '${USER_HOST}', '${USER_HOST}', 0, true, NULL
    );`;

    const res = await runPsql(conflictSql);
    const parsed = JSON.parse(res.stdout || '{}');
    const passed = parsed.success === false && parsed.code === 'IDEMPOTENCY_KEY_REUSE';
    recordResult(5, 'Event ID reuse with conflicting payload rejected with IDEMPOTENCY_KEY_REUSE', passed, `Returned code: ${parsed.code}`);
  }

  // ─────────────────────────────────────────────────────────────
  // Case 6: Concurrent route decisions on same proposal
  // Insert pending route proposal 'prop-conc-1' matching session destination_version 0
  // Two concurrent transactions decide on it (one accept, one reject)
  // Expected: 1 succeeds, 1 receives ALREADY_DECIDED
  // ─────────────────────────────────────────────────────────────
  {
    const propId = 'prop-conc-1';
    await runPsql(`
      INSERT INTO public.session_route_proposals (
        id, session_id, created_by, destination_version, destination_name,
        route_summary, status, expires_at
      ) VALUES (
        '${propId}', '${SESSION_1}', '${USER_HOST}', 0, 'New Landmark',
        '{"deltaDistanceMeters":500,"deltaDurationSeconds":60}'::jsonb,
        'pending', now() + interval '5 minutes'
      );
    `);

    const sqlDecideA = `SELECT public.decide_route_proposal('${SESSION_1}', '${propId}', '${USER_PARTNER}', 'accepted');`;
    const sqlDecideB = `SELECT public.decide_route_proposal('${SESSION_1}', '${propId}', '${USER_PARTNER}', 'accepted');`;

    const [resDecA, resDecB] = await Promise.all([runPsql(sqlDecideA), runPsql(sqlDecideB)]);
    const parsedA = JSON.parse(resDecA.stdout || '{}');
    const parsedB = JSON.parse(resDecB.stdout || '{}');

    const oneSucceeded = (parsedA.success === true && parsedB.success === false) ||
                         (parsedB.success === true && parsedA.success === false);
    const loserAlreadyDecided = (parsedA.code === 'ALREADY_DECIDED' || parsedB.code === 'ALREADY_DECIDED');

    // Also verify session destination_version was incremented to 1
    const sessVerRes = await runPsql(`SELECT destination_version, destination_name FROM public.sessions WHERE id = '${SESSION_1}';`);
    const sessRow = sessVerRes.stdout.trim().split('|');
    const destVer = parseInt(sessRow[0], 10);
    const destName = sessRow[1];

    recordResult(
      6,
      'Concurrent route decisions serialize cleanly; winner decides and advances destination_version, loser gets ALREADY_DECIDED',
      oneSucceeded && loserAlreadyDecided && destVer === 1 && destName === 'New Landmark',
      `Winner status=${parsedA.success ? parsedA.proposal?.status : parsedB.proposal?.status}, Loser code=${parsedA.success ? parsedB.code : parsedA.code}, New destination_version=${destVer}`
    );
  }

  // ─────────────────────────────────────────────────────────────
  // Case 7: Stale destination-version rejection
  // Insert proposal 'prop-stale-ver' with destination_version := 0
  // Session is now at destination_version := 1 (from Case 6)
  // Expected: DESTINATION_OBSOLETE
  // ─────────────────────────────────────────────────────────────
  {
    const propId = 'prop-stale-ver';
    await runPsql(`
      INSERT INTO public.session_route_proposals (
        id, session_id, created_by, destination_version, destination_name,
        route_summary, status, expires_at
      ) VALUES (
        '${propId}', '${SESSION_1}', '${USER_HOST}', 0, 'Outdated Route',
        '{"deltaDistanceMeters":1200}'::jsonb,
        'pending', now() + interval '5 minutes'
      );
    `);

    const sqlDecide = `SELECT public.decide_route_proposal('${SESSION_1}', '${propId}', '${USER_PARTNER}', 'accepted');`;
    const res = await runPsql(sqlDecide);
    const parsed = JSON.parse(res.stdout || '{}');
    const passed = parsed.success === false && parsed.code === 'DESTINATION_OBSOLETE';
    recordResult(7, 'Proposal with stale destination_version (0 vs 1) rejected with DESTINATION_OBSOLETE', passed, `Returned: ${res.stdout}`);
  }

  // ─────────────────────────────────────────────────────────────
  // Case 8: Authenticated role privilege test on session_music_state
  // Attempt direct UPDATE as authenticated user
  // Expected: SQLSTATE 42501 (permission denied for table session_music_state)
  // ─────────────────────────────────────────────────────────────
  {
    const sql = `
      SET ROLE authenticated;
      UPDATE public.session_music_state SET is_playing = false WHERE session_id = '${SESSION_1}';
    `;
    const res = await runPsql(sql);
    const passed = res.exitCode !== 0 && (res.stderr.includes('permission denied') || res.stderr.includes('42501'));
    recordResult(8, 'Direct UPDATE on session_music_state by authenticated role denied with 42501', passed, `stderr: ${res.stderr}`);
  }

  // ─────────────────────────────────────────────────────────────
  // Case 9: Authenticated role privilege test on session_route_proposals
  // Attempt direct UPDATE as authenticated user
  // Expected: SQLSTATE 42501 (permission denied for table session_route_proposals)
  // ─────────────────────────────────────────────────────────────
  {
    const sql = `
      SET ROLE authenticated;
      UPDATE public.session_route_proposals SET status = 'accepted' WHERE session_id = '${SESSION_1}';
    `;
    const res = await runPsql(sql);
    const passed = res.exitCode !== 0 && (res.stderr.includes('permission denied') || res.stderr.includes('42501'));
    recordResult(9, 'Direct UPDATE on session_route_proposals by authenticated role denied with 42501', passed, `stderr: ${res.stderr}`);
  }

  // ─────────────────────────────────────────────────────────────
  // Case 10: Authenticated role RPC execution test on save_music_state
  // Attempt executing save_music_state as authenticated user
  // Expected: SQLSTATE 42501 (permission denied for function save_music_state)
  // ─────────────────────────────────────────────────────────────
  {
    const sql = `
      SET ROLE authenticated;
      SELECT public.save_music_state(
        '${SESSION_1}', '${USER_HOST}', 3, 'ev-unauth', 'song-x',
        '{}'::jsonb, '${USER_HOST}', '${USER_HOST}', 0, true, NULL
      );
    `;
    const res = await runPsql(sql);
    const passed = res.exitCode !== 0 && (res.stderr.includes('permission denied') || res.stderr.includes('42501'));
    recordResult(10, 'RPC execution of save_music_state by authenticated role denied with 42501', passed, `stderr: ${res.stderr}`);
  }

  // Bonus security check: session_music_events direct mutation denied
  {
    const sql = `
      SET ROLE authenticated;
      INSERT INTO public.session_music_events (session_id, event_id, revision, payload_hash, state_snapshot)
      VALUES ('${SESSION_1}', 'ev-hack', 99, 'badhash', '{}'::jsonb);
    `;
    const res = await runPsql(sql);
    const passed = res.exitCode !== 0 && (res.stderr.includes('permission denied') || res.stderr.includes('42501'));
    recordResult(11, '[Bonus] Direct INSERT on session_music_events by authenticated role denied with 42501', passed, `stderr: ${res.stderr}`);
  }

  // ─────────────────────────────────────────────────────────────
  // Case 12: Concurrent destination updates serialize cleanly and increment version twice
  // Session is currently at destination_version = 1 (from Case 6)
  // Two concurrent calls to update_session_destination with different destinations
  // Both must succeed, one returns version 2, the other returns version 3
  // Final database state has version 3
  // ─────────────────────────────────────────────────────────────
  {
    const sqlA = `SELECT public.update_session_destination('${SESSION_1}', '${USER_HOST}', 'Highway Cafe');`;
    const sqlB = `SELECT public.update_session_destination('${SESSION_1}', '${USER_PARTNER}', 'Mountain Viewpoint');`;

    const [resA, resB] = await Promise.all([runPsql(sqlA), runPsql(sqlB)]);
    const parsedA = JSON.parse(resA.stdout || '{}');
    const parsedB = JSON.parse(resB.stdout || '{}');

    const bothSucceeded = parsedA.success === true && parsedB.success === true;
    const versions = [Number(parsedA.destinationVersion), Number(parsedB.destinationVersion)].sort();
    const distinctMonotonic = versions[0] === 2 && versions[1] === 3;

    // Verify final DB row
    const finalRes = await runPsql(`SELECT destination_version, destination_name FROM public.sessions WHERE id = '${SESSION_1}';`);
    const [finalVer, finalName] = finalRes.stdout.trim().split('|');
    const dbVerIs3 = parseInt(finalVer, 10) === 3;

    recordResult(
      12,
      'Concurrent destination updates serialize cleanly; version increments twice monotonically (1 -> 2, 3)',
      bothSucceeded && distinctMonotonic && dbVerIs3,
      `A: ver=${parsedA.destinationVersion} dest=${parsedA.destinationName}; B: ver=${parsedB.destinationVersion} dest=${parsedB.destinationName}; Final DB ver=${finalVer}`
    );
  }

  // ─────────────────────────────────────────────────────────────
  // Case 13: Direct RPC execution of update_session_destination by authenticated role denied with 42501
  // Expected: SQLSTATE 42501 (permission denied for function update_session_destination)
  // ─────────────────────────────────────────────────────────────
  {
    const sql = `
      SET ROLE authenticated;
      SELECT public.update_session_destination('${SESSION_1}', '${USER_HOST}', 'Hacker Destination');
    `;
    const res = await runPsql(sql);
    const passed = res.exitCode !== 0 && (res.stderr.includes('permission denied') || res.stderr.includes('42501'));
    recordResult(13, 'RPC execution of update_session_destination by authenticated role denied with 42501', passed, `stderr: ${res.stderr}`);
  }

  // ─────────────────────────────────────────────────────────────
  // Case 14: Non-participant destination update rejected with UNAUTHORIZED
  // Attempt update using actor ID that is neither host nor partner
  // ─────────────────────────────────────────────────────────────
  {
    const outsiderId = '00000000-0000-0000-0000-000000000099';
    const sql = `SELECT public.update_session_destination('${SESSION_1}', '${outsiderId}', 'Trespasser Point');`;
    const res = await runPsql(sql);
    const parsed = JSON.parse(res.stdout || '{}');
    const passed = parsed.success === false && parsed.code === 'UNAUTHORIZED';
    recordResult(14, 'Non-participant destination update rejected with UNAUTHORIZED', passed, `Returned: ${res.stdout}`);
  }

  console.log('\n================================================================');
  console.log(`POSTGRESQL INTEGRATION RESULTS: ${passedCount} PASSED, ${failedCount} FAILED`);
  console.log('================================================================\n');

  if (failedCount > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal error in integration suite:', err);
  process.exit(1);
});
