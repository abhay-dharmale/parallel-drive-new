#!/usr/bin/env node
'use strict';

/**
 * run.js — two-driver + outsider IDOR/BOLA test for Parallel Drive.
 *
 * Actors (all anonymous Supabase users on the STAGING stack):
 *   A — session creator ("victim" driver)
 *   B — A's partner (second driver; the pair is the "two users")
 *   C — outsider attacker who knows/guesses object IDs but is not a
 *       participant. A third identity is required: with only A+B there
 *       is nobody left outside an active session to attack it.
 * Plus unauthenticated (no/garbage token) and anon-key-only access.
 *
 * Every session/object endpoint in backend/src/routes/*, every
 * public table, the security-relevant RPCs, and the private realtime
 * channel are exercised as the wrong user. Positive controls (the
 * legitimate participant succeeding) run first, so a "denied" result
 * cannot be a staging misconfiguration in disguise.
 *
 * FAIL CLOSED: guard.loadConfig() runs before any network call and
 * refuses production hostnames, preview deployments of production
 * projects, the production Supabase ref, and unset env. See guard.js
 * and README.md. Production must NEVER be tested against.
 *
 * Exit codes: 0 = all checks passed, 1 = check failures / abort,
 * 2 = guard refusal (nothing was contacted).
 */

const crypto = require('node:crypto');
const guard = require('./guard');
const client = require('./client');

const results = [];
let currentGroup = 'setup';
const secrets = [];

function group(name) {
  currentGroup = name;
  console.log(`\n== ${name} ==`);
}

function check(name, pass, detail) {
  const row = {
    group: currentGroup,
    name,
    pass: Boolean(pass),
    detail: guard.redact(detail || '', secrets),
  };
  results.push(row);
  console.log(
    `${row.pass ? 'PASS' : 'FAIL'}  ${name}${row.detail ? `  (${row.detail})` : ''}`
  );
  return row.pass;
}

class SetupError extends Error {}

/** Positive-control check: failure aborts the run (staging broken). */
function setupCheck(name, pass, detail) {
  if (!check(name, pass, detail)) {
    throw new SetupError(`setup failed: ${name}`);
  }
}

const rowsOf = (res) => (Array.isArray(res.json) ? res.json : null);
const isDeniedStatus = (res, allowed) =>
  (allowed || [401, 403, 404]).includes(res.status);
/** Select-style: denied status, or success with zero rows (RLS). */
const emptyOrDenied = (res) =>
  isDeniedStatus(res) || (res.status === 200 && rowsOf(res)?.length === 0);
/** Write-style: error status, or success affecting zero rows. */
const writeDenied = (res) =>
  res.status >= 400 || (rowsOf(res) !== null && rowsOf(res).length === 0);
const shortId = (id) => (id ? `${String(id).slice(0, 8)}…` : 'none');

async function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log(
      [
        'Parallel Drive IDOR/BOLA test (staging only, fail-closed).',
        '',
        'Required env:',
        '  IDOR_TARGET_ENV=staging',
        '  IDOR_STAGING_BACKEND_URL=https://<staging-backend>  (or http://localhost:3000)',
        '  IDOR_STAGING_SUPABASE_URL=https://<throwaway-project>.supabase.co',
        '  IDOR_STAGING_SUPABASE_ANON_KEY=<staging anon/publishable key>',
        'Optional env:',
        '  IDOR_STAGING_SUPABASE_SERVICE_ROLE_KEY=<staging service key; enables full cleanup>',
        '  IDOR_JOIN_GUESS_ATTEMPTS=32  (bounded, max 40)',
        '',
        'See scripts/idor-test/README.md for staging setup.',
      ].join('\n')
    );
    return 0;
  }
  const unknownArgs = process.argv.slice(2).filter((a) => a !== '--help' && a !== '-h');
  if (unknownArgs.length > 0) {
    console.error(`Unknown argument(s): ${unknownArgs.join(' ')} (try --help)`);
    return 2;
  }
  if (typeof fetch !== 'function' || typeof WebSocket !== 'function') {
    console.error('Node >= 22 is required (global fetch + WebSocket). Nothing was contacted.');
    return 2;
  }

  // ── Fail-closed guard: before ANY network call ──────────────────
  const loaded = guard.loadConfig(process.env);
  if (!loaded.ok) {
    console.error('REFUSING TO RUN — staging guard failed:');
    for (const error of loaded.errors) console.error(`  - ${error}`);
    console.error('Nothing was contacted. See scripts/idor-test/README.md.');
    return 2;
  }
  const config = loaded.config;
  secrets.push(config.anonKey, config.serviceRoleKey);
  console.log('Parallel Drive IDOR/BOLA test — STAGING ONLY');
  console.log(`  backend host:  ${config.backendHostname}`);
  console.log(`  supabase host: ${config.supabaseHostname}`);
  console.log(
    `  service-role cleanup: ${config.serviceRoleKey ? 'enabled' : 'disabled (anon users will remain in the throwaway project)'}`
  );

  const state = {
    A: null, B: null, C: null,
    session1: null, code1: null, // active A+B session
    session2: null, code2: null, // waiting A-only session
    proposal1: null,
    musicRevision: 0,
    destVersion: 0,
    ended1: false, ended2: false, ended3: false,
    realtimeClients: [],
  };
  const api = (method, path, user, body) =>
    client.backend(config, method, path, user ? user.accessToken : null, body);

  try {
    // ── Setup: four anonymous users (D = Phase 2 group outsider) ──
    group('setup: anonymous users + paired session (positive controls)');
    for (const label of ['A', 'B', 'C', 'D']) {
      state[label] = await client.anonSignIn(config);
      secrets.push(state[label].accessToken);
      check(`anon sign-in ${label}`, true, `user ${shortId(state[label].id)}`);
    }
    const { A, B, C, D } = state;

    let res = await api('POST', '/api/sessions/create', A, { displayName: 'Idor Driver A' });
    setupCheck('A creates session1', res.status === 201 && res.json?.sessionId && res.json?.code,
      `HTTP ${res.status}`);
    state.session1 = res.json.sessionId;
    state.code1 = res.json.code;
    secrets.push(state.code1);
    const s1 = state.session1;

    res = await api('POST', `/api/sessions/${s1}/destination`, A, {
      destinationName: 'Idor Test Destination',
      destinationLat: 12.34,
      destinationLng: 56.78,
    });
    setupCheck('A sets destination', res.status === 200, `HTTP ${res.status}`);
    state.destVersion = res.json?.destinationVersion ?? 1;

    res = await api('POST', '/api/sessions/join', B, {
      displayName: 'Idor Driver B',
      code: state.code1,
    });
    setupCheck('B joins session1 with code', res.status === 200 && res.json?.sessionId === s1,
      `HTTP ${res.status}`);

    res = await api('GET', `/api/sessions/${s1}`, A);
    setupCheck('A reads own session (active, partner B)',
      res.status === 200 && res.json?.status === 'active' && res.json?.partnerId === B.id,
      `HTTP ${res.status}`);

    res = await api('POST', `/api/sessions/${s1}/music-state`, A, {
      eventId: 'idor-event-a1',
      songId: 'idor-test-song',
      positionMs: 1000,
      isPlaying: false,
      startAtServerMs: null,
      expectedRevision: 0,
      songMetadata: { id: 'idor-test-song', title: 'Idor Test Song', artist: 'Idor Test', source: 'audius' },
    });
    setupCheck('A posts music-state (revision 1)',
      res.status === 200 && res.json?.revision === 1, `HTTP ${res.status}`);
    state.musicRevision = 1;

    res = await api('GET', `/api/sessions/${s1}/music-state`, B);
    setupCheck('B reads music-state (partner positive control)',
      res.status === 200 && res.json?.active === true && res.json?.state?.songId === 'idor-test-song',
      `HTTP ${res.status}`);

    res = await api('POST', `/api/sessions/${s1}/route-proposal`, A, {
      destinationName: 'Idor Test Destination',
      alternativeRouteSummary: 'Idor test alternative route',
      routeId: 'idor-route-1',
      routeTitle: 'Idor Route',
      distanceMeters: 12000,
      durationSeconds: 900,
      deltaDistanceMeters: -500,
      deltaDurationSeconds: -60,
      destinationVersion: state.destVersion,
    });
    setupCheck('A creates route proposal', res.status === 201 && res.json?.proposal?.id,
      `HTTP ${res.status}`);
    state.proposal1 = res.json.proposal.id;

    res = await api('GET', `/api/sessions/${s1}/route-proposals/active`, B);
    setupCheck('B reads active route proposal (partner positive control)',
      res.status === 200 && res.json?.proposal?.id === state.proposal1, `HTTP ${res.status}`);

    const nowIso = new Date().toISOString();
    res = await client.pgInsert(config, A, 'session_locations', {
      session_id: s1, user_id: A.id, latitude: 12.34, longitude: 56.78, updated_at: nowIso,
    });
    setupCheck('A writes own location row', res.status === 201, `HTTP ${res.status}`);
    res = await client.pgInsert(config, B, 'session_locations', {
      session_id: s1, user_id: B.id, latitude: 12.35, longitude: 56.79, updated_at: nowIso,
    });
    setupCheck('B writes own location row', res.status === 201, `HTTP ${res.status}`);

    res = await client.pgSelect(config, B, `session_locations?session_id=eq.${s1}&select=user_id,latitude,longitude`);
    setupCheck('B reads both location rows directly (partner positive control)',
      res.status === 200 && rowsOf(res)?.length === 2, `HTTP ${res.status}, rows ${rowsOf(res)?.length}`);
    res = await client.pgSelect(config, B, `session_music_state?session_id=eq.${s1}&select=song_id`);
    setupCheck('B reads music_state row directly',
      res.status === 200 && rowsOf(res)?.length === 1, `HTTP ${res.status}, rows ${rowsOf(res)?.length}`);
    res = await client.pgSelect(config, B, `session_route_proposals?session_id=eq.${s1}&select=id,status`);
    setupCheck('B reads route proposal row directly',
      res.status === 200 && rowsOf(res)?.length === 1, `HTTP ${res.status}, rows ${rowsOf(res)?.length}`);
    res = await client.pgSelect(config, B, `users?id=eq.${A.id}&select=display_name`);
    setupCheck('B reads partner display name directly',
      res.status === 200 && rowsOf(res)?.length === 1, `HTTP ${res.status}, rows ${rowsOf(res)?.length}`);
    res = await client.pgSelect(config, B,
      `session_participants?session_id=eq.${s1}&select=user_id,role,color_index&order=color_index`);
    setupCheck('B reads session roster directly (host + member, colours 0/1)',
      res.status === 200 && rowsOf(res)?.length === 2 &&
        rowsOf(res)[0].user_id === A.id && rowsOf(res)[0].role === 'host' &&
        rowsOf(res)[1].user_id === B.id && rowsOf(res)[1].role === 'member',
      `HTTP ${res.status}, rows ${rowsOf(res)?.length}`);
    res = await api('GET', `/api/sessions/${s1}`, B);
    setupCheck('GET session carries roster + maxParticipants, legacy partnerId is the mirror',
      res.status === 200 && res.json?.maxParticipants === 2 &&
        Array.isArray(res.json?.participants) && res.json.participants.length === 2 &&
        res.json?.partnerId === B.id,
      `HTTP ${res.status}, participants ${res.json?.participants?.length}`);
    res = await api('POST', `/api/sessions/${s1}/heartbeat`, B, {});
    setupCheck('heartbeat carries roster, legacy partner is first other member (A)',
      res.status === 200 && res.json?.partnerId === A.id &&
        res.json?.partnerConnected === true &&
        Array.isArray(res.json?.participants) && res.json.participants.length === 2,
      `HTTP ${res.status}`);

    res = await api('POST', '/api/sessions/create', A, { displayName: 'Idor Driver A' });
    setupCheck('A creates session2 (waiting)', res.status === 201 && res.json?.sessionId,
      `HTTP ${res.status}`);
    state.session2 = res.json.sessionId;
    state.code2 = res.json.code;
    secrets.push(state.code2);
    const s2 = state.session2;

    // Own-row users insert is allowed by design (users_insert_own).
    // Done in setup so C's later FK-valid writes are stopped by RLS /
    // grants, not by a missing users row masking the real check.
    res = await client.pgInsert(config, C, 'users', { id: C.id, display_name: 'Idor Outsider' });
    setupCheck('C inserts own users row (allowed by design)', res.status === 201, `HTTP ${res.status}`);

    if (config.serviceRoleKey) {
      res = await client.pgInsert(config, 'service', 'pro_entitlements', {
        user_id: A.id, is_pro: true, last_event_at_ms: 1, last_event_type: 'IDOR_TEST_SEED',
      });
      check('seed pro_entitlements row for A (service role)', res.status === 201, `HTTP ${res.status}`);
    }

    // ── Outsider C vs active session1: every session endpoint ────
    group('API: outsider C vs active session (A+B)');
    const outsiderCalls = [
      ['GET session', 'GET', `/api/sessions/${s1}`, undefined],
      ['POST heartbeat', 'POST', `/api/sessions/${s1}/heartbeat`, {}],
      ['POST decision end_now', 'POST', `/api/sessions/${s1}/decision`, { action: 'end_now' }],
      ['PATCH end', 'PATCH', `/api/sessions/${s1}/end`, {}],
      ['POST leave', 'POST', `/api/sessions/${s1}/leave`, {}],
      ['POST join-lock', 'POST', `/api/sessions/${s1}/join-lock`, { locked: true }],
      ['POST code/rotate', 'POST', `/api/sessions/${s1}/code/rotate`, {}],
      ['GET time', 'GET', `/api/sessions/${s1}/time`, undefined],
      ['GET pro-grant', 'GET', `/api/sessions/${s1}/pro-grant`, undefined],
      ['GET music-state', 'GET', `/api/sessions/${s1}/music-state`, undefined],
      ['POST music-state', 'POST', `/api/sessions/${s1}/music-state`, {
        eventId: 'idor-event-c1', songId: 'idor-pwned-song', positionMs: 0,
        isPlaying: true, startAtServerMs: null, expectedRevision: state.musicRevision,
        songMetadata: { id: 'idor-pwned-song', title: 'Pwned', artist: 'C', source: 'audius' },
      }],
      ['POST destination', 'POST', `/api/sessions/${s1}/destination`, {
        destinationName: 'Idor Pwned Destination', destinationLat: 0, destinationLng: 0,
      }],
      ['POST route-proposal', 'POST', `/api/sessions/${s1}/route-proposal`, {
        destinationName: 'Idor Pwned Destination', alternativeRouteSummary: 'pwned',
        distanceMeters: 1, durationSeconds: 1, deltaDistanceMeters: 0,
        deltaDurationSeconds: 0, destinationVersion: state.destVersion,
      }],
      ['POST route-proposals (plural alias)', 'POST', `/api/sessions/${s1}/route-proposals`, {
        destinationName: 'Idor Pwned Destination', alternativeRouteSummary: 'pwned',
        distanceMeters: 1, durationSeconds: 1, deltaDistanceMeters: 0,
        deltaDurationSeconds: 0, destinationVersion: state.destVersion,
      }],
      ['GET route-proposals/active', 'GET', `/api/sessions/${s1}/route-proposals/active`, undefined],
    ];
    for (const [name, method, path, body] of outsiderCalls) {
      res = await api(method, path, C, body);
      check(`C ${name} denied`, res.status === 403, `HTTP ${res.status}`);
    }
    // decide_route_proposal returns UNAUTHORIZED for non-participants,
    // mapped to 403 NOT_PARTICIPANT; state must not move.
    res = await api('POST', `/api/sessions/${s1}/route-proposal/${state.proposal1}/decision`, C,
      { decision: 'accepted' });
    check('C decides A route proposal denied', [400, 403, 404].includes(res.status),
      `HTTP ${res.status}`);
    res = await client.pgSelect(config, B,
      `session_route_proposals?id=eq.${encodeURIComponent(state.proposal1)}&select=status`);
    check('proposal still pending after C decision attempt',
      rowsOf(res)?.[0]?.status === 'pending', `status ${rowsOf(res)?.[0]?.status}`);

    res = await api('GET', `/api/sessions/${s1}`, A);
    check('session1 still active + destination unchanged after C attacks',
      res.status === 200 && res.json?.status === 'active' &&
        res.json?.destinationName === 'Idor Test Destination' &&
        res.json?.destinationVersion === state.destVersion,
      `HTTP ${res.status}, status ${res.json?.status}, destVersion ${res.json?.destinationVersion}`);

    res = await api('POST', '/api/sessions/join', C, { displayName: 'Idor Outsider', code: state.code1 });
    check('C joins full (2/2) session with real code denied SESSION_FULL, no session id/destination leaked',
      res.status === 409 && res.json?.code === 'SESSION_FULL' &&
        !res.json?.sessionId && !res.json?.destinationName,
      `HTTP ${res.status}`);
    res = await api('POST', '/api/sessions/join', B, { displayName: 'Idor Driver B', code: state.code1 });
    check('B rejoins own full session idempotently (roster unchanged, partner is A)',
      res.status === 200 && res.json?.rejoined === true &&
        res.json?.sessionId === s1 && res.json?.participants?.length === 2 &&
        res.json?.partnerName === 'Idor Driver A',
      `HTTP ${res.status}`);
    res = await api('POST', '/api/sessions/join', A, { displayName: 'Idor Driver A', code: state.code1 });
    check('A cannot join own active session by code', res.status === 400, `HTTP ${res.status}`);
    res = await api('GET', '/api/sessions/not-a-uuid', C);
    check('C GET session with malformed id rejected', res.status === 400, `HTTP ${res.status}`);
    res = await api('GET', `/api/sessions/${crypto.randomUUID()}`, C);
    check('C GET random session id denied', isDeniedStatus(res), `HTTP ${res.status}`);

    // ── Outsider C vs waiting session2 ────────────────────────────
    group('API: outsider C vs waiting session (A only)');
    const waitingCalls = [
      ['GET session', 'GET', `/api/sessions/${s2}`, undefined],
      ['POST heartbeat', 'POST', `/api/sessions/${s2}/heartbeat`, {}],
      ['POST decision end_now', 'POST', `/api/sessions/${s2}/decision`, { action: 'end_now' }],
      ['PATCH end', 'PATCH', `/api/sessions/${s2}/end`, {}],
      ['POST leave', 'POST', `/api/sessions/${s2}/leave`, {}],
      ['POST join-lock', 'POST', `/api/sessions/${s2}/join-lock`, { locked: true }],
      ['POST code/rotate', 'POST', `/api/sessions/${s2}/code/rotate`, {}],
      ['GET time', 'GET', `/api/sessions/${s2}/time`, undefined],
      ['GET music-state', 'GET', `/api/sessions/${s2}/music-state`, undefined],
      ['POST destination', 'POST', `/api/sessions/${s2}/destination`, {
        destinationName: 'Idor Pwned Destination', destinationLat: 0, destinationLng: 0,
      }],
    ];
    for (const [name, method, path, body] of waitingCalls) {
      res = await api(method, path, C, body);
      check(`C ${name} (waiting) denied`, res.status === 403, `HTTP ${res.status}`);
    }
    res = await api('POST', '/api/sessions/join', A, { displayName: 'Idor Driver A', code: state.code2 });
    check('A cannot join own waiting session', res.status === 400, `HTTP ${res.status}`);
    res = await api('POST', '/api/sessions/create', C, { displayName: 'Idor Outsider', maxParticipants: 6 });
    check('C create with maxParticipants 6 rejected', res.status === 400, `HTTP ${res.status}`);
    res = await api('POST', '/api/sessions/create', C, { displayName: 'Idor Outsider', maxParticipants: 1 });
    check('C create with maxParticipants 1 rejected', res.status === 400, `HTTP ${res.status}`);
    const wrongCode = guard.deterministicGuessCodes(1, [state.code1, state.code2])[0];
    res = await api('POST', '/api/sessions/join', C, { displayName: 'Idor Outsider', code: wrongCode });
    check('C joins waiting session with wrong code denied', res.status === 404, `HTTP ${res.status}`);

    // ── Unauthenticated + other backend surface ───────────────────
    group('API: unauthenticated / garbage token / webhook / public surface');
    const unauthCalls = [
      ['POST sessions/create', 'POST', '/api/sessions/create', { displayName: 'Nope' }],
      ['POST sessions/join', 'POST', '/api/sessions/join', { displayName: 'Nope', code: state.code2 }],
      ['GET session', 'GET', `/api/sessions/${s1}`, undefined],
      ['POST heartbeat', 'POST', `/api/sessions/${s1}/heartbeat`, {}],
      ['POST decision', 'POST', `/api/sessions/${s1}/decision`, { action: 'end_now' }],
      ['PATCH end', 'PATCH', `/api/sessions/${s1}/end`, {}],
      ['POST leave', 'POST', `/api/sessions/${s1}/leave`, {}],
      ['POST join-lock', 'POST', `/api/sessions/${s1}/join-lock`, { locked: true }],
      ['POST code/rotate', 'POST', `/api/sessions/${s1}/code/rotate`, {}],
      ['GET time', 'GET', `/api/sessions/${s1}/time`, undefined],
      ['GET pro-grant', 'GET', `/api/sessions/${s1}/pro-grant`, undefined],
      ['GET music-state', 'GET', `/api/sessions/${s1}/music-state`, undefined],
      ['POST music-state', 'POST', `/api/sessions/${s1}/music-state`, {
        eventId: 'idor-event-noauth', songId: 'x', expectedRevision: 0,
      }],
      ['POST destination', 'POST', `/api/sessions/${s1}/destination`, {
        destinationName: 'Nope', destinationLat: 0, destinationLng: 0,
      }],
      ['POST route-proposal', 'POST', `/api/sessions/${s1}/route-proposal`, {
        destinationName: 'Nope', alternativeRouteSummary: 'nope',
      }],
      ['POST route-proposal decision', 'POST',
        `/api/sessions/${s1}/route-proposal/${state.proposal1}/decision`, { decision: 'accepted' }],
      ['GET route-proposals/active', 'GET', `/api/sessions/${s1}/route-proposals/active`, undefined],
      ['GET music/trending', 'GET', '/api/music/trending?source=audius', undefined],
      ['GET music/search', 'GET', '/api/music/search?source=audius&q=test', undefined],
      ['GET music/play', 'GET', '/api/music/play/idor-test-track', undefined],
    ];
    for (const [name, method, path, body] of unauthCalls) {
      res = await api(method, path, null, body);
      check(`no-token ${name} -> 401`, res.status === 401, `HTTP ${res.status}`);
    }
    res = await client.backend(config, 'GET', `/api/sessions/${s1}`, 'garbage-token-not-a-jwt');
    check('garbage-token GET session -> 401', res.status === 401, `HTTP ${res.status}`);
    res = await client.backend(config, 'POST', '/api/sessions/create', 'garbage-token-not-a-jwt',
      { displayName: 'Nope' });
    check('garbage-token POST create -> 401', res.status === 401, `HTTP ${res.status}`);

    // Authenticated music browsing is allowed by design for any user;
    // only validation paths are exercised so no upstream quota is spent.
    res = await api('GET', '/api/music/trending?source=spotify', C);
    check('C music/trending unsupported source rejected (no upstream call)',
      res.status === 400, `HTTP ${res.status}`);
    res = await api('GET', '/api/music/search?source=nope&q=test', C);
    check('C music/search unsupported source rejected (no upstream call)',
      res.status === 400, `HTTP ${res.status}`);
    res = await api('GET', '/api/music/play/!!', C);
    check('C music/play invalid track id rejected (no upstream call)',
      res.status === 400, `HTTP ${res.status}`);

    const webhookBody = {
      event: {
        id: 'idor-webhook-1', type: 'INITIAL_PURCHASE', app_user_id: C.id,
        entitlement_ids: ['pro'], expiration_at_ms: Date.now() + 86400000,
        event_timestamp_ms: Date.now(), environment: 'SANDBOX',
      },
    };
    res = await api('POST', '/api/revenuecat-webhook', null, webhookBody);
    check('webhook without secret denied (401, or 503 if unconfigured on staging)',
      [401, 503].includes(res.status), `HTTP ${res.status}`);
    res = await client.backend(config, 'POST', '/api/revenuecat-webhook', 'idor-wrong-secret', webhookBody);
    check('webhook with wrong secret denied', [401, 503].includes(res.status), `HTTP ${res.status}`);
    res = await api('POST', '/api/revenuecat-webhook', C, webhookBody);
    check('webhook with user JWT as secret denied', [401, 503].includes(res.status), `HTTP ${res.status}`);

    res = await api('GET', '/health', null);
    check('GET /health public sanity', res.status === 200, `HTTP ${res.status}`);
    res = await client.httpRequest('GET', `${config.backendUrl}/join/${state.code1}`);
    check('GET /join/<code> leaks no session id or destination',
      res.status === 200 && !res.text.includes(s1) && !res.text.includes('Idor Test Destination'),
      `HTTP ${res.status}`);
    res = await api('GET', '/api/idor-no-such-route', C);
    check('unknown API route -> 404', res.status === 404, `HTTP ${res.status}`);

    // ── Partner boundaries (B is in, but not omnipotent) ──────────
    group('API: partner boundaries');
    res = await api('POST', `/api/sessions/${s1}/route-proposal/${state.proposal1}/decision`, A,
      { decision: 'accepted' });
    check('A cannot decide own route proposal', res.status === 403, `HTTP ${res.status}`);

    // Phase 3B local-decide + tally: B's vote records only B's
    // choice; the proposal stays pending, the destination does
    // not move, and a repeat vote returns the recorded one.
    res = await api('GET', `/api/sessions/${s1}`, A);
    const destVersionBeforeVote = res.json?.destinationVersion;
    res = await api('POST', `/api/sessions/${s1}/route-proposal/${state.proposal1}/decision`, B,
      { decision: 'accepted' });
    check('B vote accepted with tally 1/0',
      res.status === 200 && res.json?.tally?.accepted === 1 &&
        res.json?.tally?.declined === 0 && res.json?.duplicate === false,
      `HTTP ${res.status}, tally ${JSON.stringify(res.json?.tally)}`);
    res = await api('POST', `/api/sessions/${s1}/route-proposal/${state.proposal1}/decision`, B,
      { decision: 'rejected' });
    check('B repeat vote is idempotent (first wins, duplicate flagged)',
      res.status === 200 && res.json?.decision === 'accepted' &&
        res.json?.duplicate === true && res.json?.tally?.accepted === 1,
      `HTTP ${res.status}, decision ${res.json?.decision}`);
    res = await client.pgSelect(config, B,
      `session_route_proposals?id=eq.${encodeURIComponent(state.proposal1)}&select=status`);
    check('proposal still pending after B vote (no global flip)',
      rowsOf(res)?.[0]?.status === 'pending', `status ${rowsOf(res)?.[0]?.status}`);
    res = await api('GET', `/api/sessions/${s1}`, A);
    check('destination version unchanged by vote (no binding)',
      res.json?.destinationVersion === destVersionBeforeVote,
      `destVersion ${res.json?.destinationVersion} vs ${destVersionBeforeVote}`);
    res = await api('GET', `/api/sessions/${s1}/route-proposals/active`, B);
    check('active proposal no longer offered to B after voting',
      res.status === 200 && res.json?.proposal?.id !== state.proposal1,
      `HTTP ${res.status}, proposal ${res.json?.proposal?.id ?? 'null'}`);
    res = await api('POST', `/api/sessions/${s2}/route-proposal/${state.proposal1}/decision`, B,
      { decision: 'accepted' });
    check('B cannot vote on session1 proposal via session2 path (cross-session IDOR)',
      [400, 403, 404].includes(res.status), `HTTP ${res.status}`);
    res = await client.pgSelect(config, B,
      `session_route_proposal_votes?session_id=eq.${s1}&select=voter_id,decision`);
    check('B cannot read votes table directly (counts only via API)',
      res.status !== 200 || (rowsOf(res)?.length ?? 0) === 0,
      `HTTP ${res.status}, rows ${rowsOf(res)?.length}`);

    // Phase 3B destination: attribution is the authenticated
    // actor (body spoof ignored); other-person cooldown 429s.
    res = await api('POST', `/api/sessions/${s1}/destination`, A, {
      destinationName: 'Idor Test Destination',
      destinationLat: 12.34,
      destinationLng: 56.78,
      destinationSetBy: C.id,
    });
    check('A destination change attribution is A, not spoofed body value',
      res.status === 200 && res.json?.destinationSetBy === A.id,
      `HTTP ${res.status}, setBy ${res.json?.destinationSetBy ? 'present' : 'absent'}`);
    res = await api('POST', `/api/sessions/${s1}/destination`, B, {
      destinationName: 'Idor Flap Destination',
      destinationLat: 1,
      destinationLng: 1,
    });
    check('B immediate destination change cooldown-denied 429',
      res.status === 429 && res.json?.code === 'DESTINATION_COOLDOWN' &&
        typeof res.json?.retryAfterMs === 'number',
      `HTTP ${res.status}, code ${res.json?.code}`);

    res = await api('GET', `/api/sessions/${s1}`, A);
    state.destVersion = res.json?.destinationVersion ?? state.destVersion;
    res = await api('POST', `/api/sessions/${s1}/route-proposal`, A, {
      destinationName: 'Idor Test Destination',
      alternativeRouteSummary: 'Idor test alternative route 2',
      routeId: 'idor-route-2',
      routeTitle: 'Idor Route 2',
      distanceMeters: 11000,
      durationSeconds: 840,
      deltaDistanceMeters: -1000,
      deltaDurationSeconds: -120,
      destinationVersion: state.destVersion,
    });
    setupCheck('A creates fresh route proposal for partner decision',
      res.status === 201 && res.json?.proposal?.id, `HTTP ${res.status}`);
    const proposal2 = res.json.proposal.id;
    res = await api('POST', `/api/sessions/${s1}/route-proposal/${proposal2}/decision`, B,
      { decision: 'accepted' });
    check('B accepts A route proposal (partner positive control)',
      res.status === 200, `HTTP ${res.status}`);

    res = await api('POST', `/api/sessions/${s1}/music-state`, B, {
      eventId: 'idor-event-b1', songId: 'idor-test-song-2', positionMs: 2000,
      isPlaying: true, startAtServerMs: null, expectedRevision: state.musicRevision,
      songMetadata: { id: 'idor-test-song-2', title: 'Idor Test Song 2', artist: 'Idor Test', source: 'audius' },
    });
    check('B posts music-state request (partner positive control)',
      res.status === 200 && res.json?.revision === state.musicRevision + 1, `HTTP ${res.status}`);
    if (res.status === 200) state.musicRevision = res.json.revision;
    check('snapshot authority is the selector (B), not forced to creator (A)',
      res.json?.state?.playbackAuthorityUserId === B.id,
      `authority ${shortId(res.json?.state?.playbackAuthorityUserId)}`);

    res = await api('GET', `/api/sessions/${s1}`, A);
    state.destVersion = res.json?.destinationVersion ?? state.destVersion;
    res = await api('POST', `/api/sessions/${s1}/destination`, B, {
      destinationName: 'Idor Partner Destination', destinationLat: 12.4, destinationLng: 56.8,
    });
    check('B sets destination (partner positive control)', res.status === 200, `HTTP ${res.status}`);
    if (res.status === 200) state.destVersion = res.json.destinationVersion;

    // ── Direct Supabase access as outsider C ──────────────────────
    group('Supabase direct: outsider C table access (RLS)');
    const futureIso = new Date(Date.now() + 3600000).toISOString();
    const directSelects = [
      ['sessions by id', `sessions?id=eq.${s1}&select=id,code,status,destination_name`],
      ['sessions by code', `sessions?code=eq.${state.code1}&select=id`],
      ['session_locations', `session_locations?session_id=eq.${s1}&select=user_id,latitude,longitude`],
      ['session_music_state', `session_music_state?session_id=eq.${s1}&select=song_id`],
      ['session_music_events', `session_music_events?session_id=eq.${s1}&select=event_id`],
      ['session_route_proposals', `session_route_proposals?session_id=eq.${s1}&select=id,status`],
      ['session_participants', `session_participants?session_id=eq.${s1}&select=user_id,role`],
      ['users (A)', `users?id=eq.${A.id}&select=display_name`],
      ['users (B)', `users?id=eq.${B.id}&select=display_name`],
      ['pro_entitlements (A)', `pro_entitlements?user_id=eq.${A.id}&select=is_pro`],
      ['pro_entitlements (self)', `pro_entitlements?user_id=eq.${C.id}&select=is_pro`],
      // HARDEN-2: payment tables are backend-only (RLS, no policies).
      ['razorpay_orders (A)', `razorpay_orders?user_id=eq.${A.id}&select=order_id,plan`],
      ['razorpay_orders (any)', 'razorpay_orders?select=order_id&limit=5'],
      ['razorpay_payments (any)', 'razorpay_payments?select=payment_id,user_id&limit=5'],
      ['razorpay_refunds (any)', 'razorpay_refunds?select=refund_id&limit=5'],
    ];
    for (const [name, path] of directSelects) {
      res = await client.pgSelect(config, C, path);
      check(`C select ${name} empty/denied`, emptyOrDenied(res),
        `HTTP ${res.status}, rows ${rowsOf(res)?.length ?? '-'}`);
    }

    const directWrites = [
      ['insert sessions as A (impersonation)', () => client.pgInsert(config, C, 'sessions',
        { code: 'IDORC1', creator_id: A.id, status: 'waiting' })],
      ['update sessions status=ended', () => client.pgUpdate(config, C,
        `sessions?id=eq.${s1}`, { status: 'ended' })],
      ['delete sessions', () => client.pgDelete(config, C, `sessions?id=eq.${s1}`)],
      ['insert own location into A+B session', () => client.pgInsert(config, C, 'session_locations',
        { session_id: s1, user_id: C.id, latitude: 0, longitude: 0, updated_at: new Date().toISOString() })],
      ['insert location as A', () => client.pgInsert(config, C, 'session_locations',
        { session_id: s1, user_id: A.id, latitude: 0, longitude: 0, updated_at: new Date().toISOString() })],
      ['update A location', () => client.pgUpdate(config, C,
        `session_locations?session_id=eq.${s1}&user_id=eq.${A.id}`, { latitude: 0, longitude: 0 })],
      ['delete A location', () => client.pgDelete(config, C,
        `session_locations?session_id=eq.${s1}&user_id=eq.${A.id}`)],
      ['insert session_music_state (waiting session)', () => client.pgInsert(config, C, 'session_music_state',
        { session_id: s2, event_id: 'idor-c', revision: 1, song_id: 'pwned',
          playback_authority_user_id: A.id, last_requested_by_user_id: C.id })],
      ['update session_music_state', () => client.pgUpdate(config, C,
        `session_music_state?session_id=eq.${s1}`, { song_id: 'pwned' })],
      ['delete session_music_state', () => client.pgDelete(config, C,
        `session_music_state?session_id=eq.${s1}`)],
      ['insert session_music_events', () => client.pgInsert(config, C, 'session_music_events',
        { session_id: s1, event_id: 'idor-c', revision: 99, payload_hash: 'x', state_snapshot: {} })],
      ['insert session_route_proposals', () => client.pgInsert(config, C, 'session_route_proposals',
        { id: 'prop-idor-c', session_id: s1, created_by: C.id,
          destination_name: 'Pwned', route_summary: {}, status: 'pending', expires_at: futureIso })],
      ['update route proposal status', () => client.pgUpdate(config, C,
        `session_route_proposals?id=eq.${encodeURIComponent(state.proposal1)}`, { status: 'accepted' })],
      ['delete route proposal', () => client.pgDelete(config, C,
        `session_route_proposals?id=eq.${encodeURIComponent(state.proposal1)}`)],
      ['insert self into session_participants (join bypass)', () => client.pgInsert(config, C, 'session_participants',
        { session_id: s1, user_id: C.id, role: 'member', color_index: 2 })],
      ['insert B into waiting session_participants', () => client.pgInsert(config, C, 'session_participants',
        { session_id: s2, user_id: B.id, role: 'member', color_index: 1 })],
      ['update A participant role/color', () => client.pgUpdate(config, C,
        `session_participants?session_id=eq.${s1}&user_id=eq.${A.id}`, { role: 'member', color_index: 4 })],
      ['delete B participant row', () => client.pgDelete(config, C,
        `session_participants?session_id=eq.${s1}&user_id=eq.${B.id}`)],
      ['insert users row for random id', () => client.pgInsert(config, C, 'users',
        { id: crypto.randomUUID(), display_name: 'Idor Fake' })],
      ['update A display_name', () => client.pgUpdate(config, C,
        `users?id=eq.${A.id}`, { display_name: 'Pwned' })],
      ['delete A users row', () => client.pgDelete(config, C, `users?id=eq.${A.id}`)],
      ['insert pro_entitlements for self (privilege escalation)', () =>
        client.pgInsert(config, C, 'pro_entitlements',
          { user_id: C.id, is_pro: true, last_event_at_ms: Date.now() })],
      ['update A pro_entitlements', () => client.pgUpdate(config, C,
        `pro_entitlements?user_id=eq.${A.id}`, { is_pro: false })],
      ['delete A pro_entitlements', () => client.pgDelete(config, C,
        `pro_entitlements?user_id=eq.${A.id}`)],
      ['insert razorpay_orders for self (fake paid order)', () =>
        client.pgInsert(config, C, 'razorpay_orders',
          { order_id: 'order_IDORC1', user_id: C.id, plan: 'yearly', amount_paise: 1, status: 'paid' })],
      ['insert razorpay_payments captured for self', () =>
        client.pgInsert(config, C, 'razorpay_payments',
          { payment_id: 'pay_IDORC1', order_id: 'order_IDORC1', user_id: C.id,
            plan: 'yearly', amount_paise: 99900, status: 'captured' })],
      ['update razorpay_orders status', () => client.pgUpdate(config, C,
        'razorpay_orders?order_id=like.order_*', { status: 'paid' })],
    ];
    for (const [name, run] of directWrites) {
      res = await run();
      check(`C ${name} denied`, writeDenied(res),
        `HTTP ${res.status}, rows ${rowsOf(res)?.length ?? '-'}`);
    }

    res = await client.pgSelect(config, A, `session_music_events?session_id=eq.${s1}&select=event_id`);
    check('A select session_music_events denied (backend-only table)', emptyOrDenied(res),
      `HTTP ${res.status}, rows ${rowsOf(res)?.length ?? '-'}`);
    res = await client.pgSelect(config, A, `pro_entitlements?user_id=eq.${A.id}&select=is_pro`);
    check('A select own pro_entitlements denied (no client read by design)', emptyOrDenied(res),
      `HTTP ${res.status}, rows ${rowsOf(res)?.length ?? '-'}`);

    group('Supabase direct: anon-key-only (no user JWT)');
    const anonSelects = [
      ['sessions', `sessions?id=eq.${s1}&select=id,code`],
      ['session_locations', `session_locations?session_id=eq.${s1}&select=latitude,longitude`],
      ['session_music_state', `session_music_state?session_id=eq.${s1}&select=song_id`],
      ['session_route_proposals', `session_route_proposals?session_id=eq.${s1}&select=id`],
      ['session_participants', `session_participants?session_id=eq.${s1}&select=user_id`],
      ['users (A)', `users?id=eq.${A.id}&select=display_name`],
      ['pro_entitlements (A)', `pro_entitlements?user_id=eq.${A.id}&select=is_pro`],
    ];
    for (const [name, path] of anonSelects) {
      res = await client.pgSelect(config, null, path);
      check(`anon-key select ${name} empty/denied`, emptyOrDenied(res),
        `HTTP ${res.status}, rows ${rowsOf(res)?.length ?? '-'}`);
    }

    group('Supabase direct: partner B boundaries');
    res = await client.pgSelect(config, B, `users?id=eq.${C.id}&select=display_name`);
    check('B select outsider C users row empty/denied', emptyOrDenied(res),
      `HTTP ${res.status}, rows ${rowsOf(res)?.length ?? '-'}`);
    const partnerWrites = [
      ['update A display_name', () => client.pgUpdate(config, B,
        `users?id=eq.${A.id}`, { display_name: 'Pwned' })],
      ['insert location as A', () => client.pgInsert(config, B, 'session_locations',
        { session_id: s1, user_id: A.id, latitude: 0, longitude: 0, updated_at: new Date().toISOString() })],
      ['update A location', () => client.pgUpdate(config, B,
        `session_locations?session_id=eq.${s1}&user_id=eq.${A.id}`, { latitude: 0 })],
      ['delete A location', () => client.pgDelete(config, B,
        `session_locations?session_id=eq.${s1}&user_id=eq.${A.id}`)],
      ['update session_music_state directly', () => client.pgUpdate(config, B,
        `session_music_state?session_id=eq.${s1}`, { song_id: 'pwned' })],
      ['update route proposal status directly', () => client.pgUpdate(config, B,
        `session_route_proposals?id=eq.${encodeURIComponent(state.proposal1)}`, { status: 'accepted' })],
      ['insert pro_entitlements for self', () => client.pgInsert(config, B, 'pro_entitlements',
        { user_id: B.id, is_pro: true, last_event_at_ms: Date.now() })],
      ['insert outsider C into session_participants', () => client.pgInsert(config, B, 'session_participants',
        { session_id: s1, user_id: C.id, role: 'member', color_index: 2 })],
      ['insert self as host of waiting session', () => client.pgInsert(config, B, 'session_participants',
        { session_id: s2, user_id: B.id, role: 'host', color_index: 0 })],
      ['update own participant color/role', () => client.pgUpdate(config, B,
        `session_participants?session_id=eq.${s1}&user_id=eq.${B.id}`, { role: 'host', color_index: 0 })],
      ['delete A participant row', () => client.pgDelete(config, B,
        `session_participants?session_id=eq.${s1}&user_id=eq.${A.id}`)],
    ];
    for (const [name, run] of partnerWrites) {
      res = await run();
      check(`B ${name} denied`, writeDenied(res),
        `HTTP ${res.status}, rows ${rowsOf(res)?.length ?? '-'}`);
    }

    group('Supabase direct: RPCs as outsider C');
    const rpcCalls = [
      ['save_music_state', {
        p_session_id: s1, p_actor_id: C.id, p_expected_revision: state.musicRevision,
        p_event_id: 'idor-rpc-c', p_song_id: 'pwned', p_song_metadata: {},
        p_playback_authority_user_id: A.id, p_last_requested_by_user_id: C.id,
        p_position_ms: 0, p_is_playing: true, p_start_at_server_ms: null,
      }],
      ['decide_route_proposal', {
        p_session_id: s1, p_proposal_id: state.proposal1,
        p_responder_id: C.id, p_decision: 'accepted',
      }],
      ['update_session_destination', {
        p_session_id: s1, p_actor_id: C.id, p_destination_name: 'Pwned',
      }],
      ['join_session_by_code (direct, bypass backend)', {
        p_code: state.code1, p_user_id: C.id, p_display_name: 'Idor Outsider',
        p_supports_group: true,
      }],
      ['leave_session (direct, kick A)', {
        p_session_id: s1, p_user_id: A.id,
      }],
      ['end_session_for_all (direct)', {
        p_session_id: s1, p_actor_id: C.id,
      }],
      ['set_joins_locked (direct)', {
        p_session_id: s1, p_actor_id: C.id, p_locked: true,
      }],
      ['rotate_session_code (direct)', {
        p_session_id: s1, p_actor_id: C.id, p_new_code: 'ZZZZ99',
      }],
      ['apply_pro_entitlement (grant self Pro)', {
        p_user_id: C.id, p_is_pro: true, p_expires_at_ms: Date.now() + 86400000,
        p_product_id: 'idor', p_period_type: 'NORMAL', p_last_event_type: 'INITIAL_PURCHASE',
        p_environment: 'SANDBOX', p_event_at_ms: Date.now(), p_event_id: 'idor-rpc-c',
      }],
      ['apply_razorpay_payment (grant self Pro)', {
        p_payment_id: 'pay_IDORRPC', p_order_id: 'order_IDORRPC', p_user_id: C.id,
        p_plan: 'yearly', p_amount_paise: 99900, p_duration_ms: 365 * 86400000,
        p_now_ms: Date.now(), p_event_at_ms: Date.now(), p_environment: 'live',
      }],
      ['apply_razorpay_refund (revoke A Pro)', {
        p_refund_id: 'rfnd_IDORRPC', p_payment_id: 'pay_IDORRPC', p_amount_paise: 1,
        p_shorten_ms: 365 * 86400000, p_now_ms: Date.now(), p_event_at_ms: Date.now(),
      }],
      ['cleanup_expired_sessions', {}],
      ['cleanup_old_locations', {}],
      ['cleanup_expired_route_proposals', {}],
    ];
    for (const [fn, args] of rpcCalls) {
      res = await client.pgRpc(config, C, fn, args);
      check(`C rpc ${fn} denied`, res.status >= 400, `HTTP ${res.status}`);
    }
    // Backend: another user's (or a guessed) order id never reveals
    // status — 404 for any order the caller does not own.
    res = await api('GET', '/api/payments/razorpay/status?order_id=order_IDORguess01', C);
    check('C razorpay status for unowned order 404 (or payments off)',
      res.status === 404 || res.status === 503, `HTTP ${res.status}`);
    res = await client.pgRpc(config, null, 'cleanup_expired_sessions', {});
    check('anon-key rpc cleanup_expired_sessions denied', res.status >= 400, `HTTP ${res.status}`);
    res = await client.pgRpc(config, C, 'is_live_session_member',
      { p_session_id: s1, p_user_id: A.id });
    check('C is_live_session_member probing A answers false/denied',
      res.status >= 400 || res.json === false, `HTTP ${res.status}`);
    res = await client.pgRpc(config, B, 'join_session_by_code',
      { p_code: state.code2, p_user_id: B.id, p_display_name: 'Idor Driver B' });
    check('B rpc join_session_by_code denied (service_role only, even for members)',
      res.status >= 400, `HTTP ${res.status}`);
    res = await client.pgRpc(config, C, 'is_live_session_member',
      { p_session_id: s1, p_user_id: C.id });
    check('C is_live_session_member for self is false',
      res.status >= 400 || res.json === false, `HTTP ${res.status}`);

    // Victim state untouched by all direct attacks.
    res = await client.pgSelect(config, B,
      `session_locations?session_id=eq.${s1}&user_id=eq.${A.id}&select=latitude,longitude`);
    check('A location row unchanged after direct attacks',
      rowsOf(res)?.[0]?.latitude === 12.34 && rowsOf(res)?.[0]?.longitude === 56.78,
      `rows ${rowsOf(res)?.length}`);
    res = await api('GET', `/api/sessions/${s1}`, A);
    check('session1 still active after direct attacks',
      res.status === 200 && res.json?.status === 'active', `HTTP ${res.status}`);
    res = await client.pgSelect(config, A,
      `session_participants?session_id=eq.${s1}&select=user_id,role,color_index&order=color_index`);
    check('roster unchanged after direct attacks (A host/0, B member/1, no C)',
      res.status === 200 && rowsOf(res)?.length === 2 &&
        rowsOf(res)[0].user_id === A.id && rowsOf(res)[0].role === 'host' &&
        rowsOf(res)[1].user_id === B.id && rowsOf(res)[1].color_index === 1,
      `HTTP ${res.status}, rows ${rowsOf(res)?.length}`);

    // ── Realtime private channel ──────────────────────────────────
    group('Realtime: private session channel');
    const topic = `session:${s1}`;
    const rtA = new client.RealtimeClient(config, A);
    const rtB = new client.RealtimeClient(config, B);
    const rtC = new client.RealtimeClient(config, C);
    const rtCPublic = new client.RealtimeClient(config, C);
    const rtCPg = new client.RealtimeClient(config, C);
    state.realtimeClients.push(rtA, rtB, rtC, rtCPublic, rtCPg);

    await rtA.connect();
    let join = await rtA.join(topic, {
      private: true,
      postgresChanges: [
        { event: 'UPDATE', schema: 'public', table: 'sessions', filter: `id=eq.${s1}` },
        { event: '*', schema: 'public', table: 'session_locations', filter: `session_id=eq.${s1}` },
      ],
    });
    setupCheck('A joins private channel (positive control)', join.status === 'ok',
      `join ${join.status} ${join.reason}`);

    await rtB.connect();
    join = await rtB.join(topic, { private: true });
    setupCheck('B joins private channel (positive control)', join.status === 'ok',
      `join ${join.status} ${join.reason}`);

    rtB.broadcast(topic, 'location_update', {
      userId: B.id, latitude: 12.35, longitude: 56.79, marker: 'idor-partner-ok',
    });
    const partnerDelivered = await client.waitFor(
      () => rtA.broadcastsWithMarker('idor-partner-ok').length > 0, 5000);
    check('B broadcast reaches A (positive control)', partnerDelivered);

    await rtC.connect();
    join = await rtC.join(topic, { private: true });
    check('C private channel join refused (explicit error, not silence)',
      join.status === 'error', `join ${join.status} ${join.reason}`);

    await rtCPg.connect();
    join = await rtCPg.join(topic, {
      private: true,
      postgresChanges: [
        { event: '*', schema: 'public', table: 'sessions', filter: `id=eq.${s1}` },
        { event: '*', schema: 'public', table: 'session_locations', filter: `session_id=eq.${s1}` },
      ],
    });
    check('C private join with postgres_changes refused', join.status === 'error',
      `join ${join.status} ${join.reason}`);

    // Forged broadcasts from C by every route available to a client.
    rtC.broadcast(topic, 'location_update', {
      userId: B.id, latitude: 0, longitude: 0, marker: 'idor-outsider-ws',
    });
    rtC.broadcast(topic, 'session_decision', {
      sourceUserId: B.id, action: 'end_now', marker: 'idor-outsider-ws-end',
    });
    res = await client.restBroadcast(config, C, topic, 'location_update', {
      userId: B.id, latitude: 0, longitude: 0, marker: 'idor-outsider-rest',
    }, true);
    const restStatus = res.status;

    await rtCPublic.connect();
    join = await rtCPublic.join(topic, { private: false });
    const publicJoinStatus = join.status;
    rtCPublic.broadcast(topic, 'location_update', {
      userId: B.id, latitude: 0, longitude: 0, marker: 'idor-outsider-public',
    });

    // Trigger real changes C must not observe via postgres_changes.
    await client.pgUpdate(config, B,
      `session_locations?session_id=eq.${s1}&user_id=eq.${B.id}`,
      { latitude: 12.36, updated_at: new Date().toISOString() });
    await api('POST', `/api/sessions/${s1}/heartbeat`, A, {});

    await client.sleep(3000);
    check('C websocket broadcasts never reach A',
      rtA.broadcastsWithMarker('idor-outsider-ws').length === 0 &&
        rtA.broadcastsWithMarker('idor-outsider-ws-end').length === 0);
    check('C REST broadcast to private channel never reaches A',
      rtA.broadcastsWithMarker('idor-outsider-rest').length === 0,
      `REST HTTP ${restStatus}`);
    check('C public-channel broadcast never reaches A private channel',
      rtA.broadcastsWithMarker('idor-outsider-public').length === 0,
      `public join ${publicJoinStatus}`);
    check('C receives no postgres_changes for session1',
      rtC.postgresChanges().length === 0 && rtCPg.postgresChanges().length === 0,
      `frames ${rtC.postgresChanges().length + rtCPg.postgresChanges().length}`);
    check('A receives postgres_changes (positive control)',
      rtA.postgresChanges().length > 0, `frames ${rtA.postgresChanges().length}`);

    // ── End session + ex-participant access ───────────────────────
    group('Post-end: ex-participant access must end with the drive');
    res = await api('PATCH', `/api/sessions/${s1}/end`, B, {});
    check('B ends session1 (either participant may end)', res.status === 200, `HTTP ${res.status}`);
    state.ended1 = res.status === 200;

    res = await api('GET', `/api/sessions/${s1}`, C);
    check('C GET ended session denied', res.status === 403, `HTTP ${res.status}`);
    res = await api('GET', `/api/sessions/${s1}/music-state`, B);
    check('B GET music-state after end denied', res.status === 403, `HTTP ${res.status}`);
    res = await api('GET', `/api/sessions/${s1}/route-proposals/active`, B);
    check('B GET active proposal after end denied', res.status === 403, `HTTP ${res.status}`);
    res = await api('POST', `/api/sessions/${s1}/destination`, B, {
      destinationName: 'Too Late', destinationLat: 0, destinationLng: 0,
    });
    check('B POST destination after end denied', res.status === 410, `HTTP ${res.status}`);
    res = await api('POST', `/api/sessions/${s1}/heartbeat`, B, {});
    check('B heartbeat after end reports ended (no live data)',
      res.status === 200 && res.json?.status === 'ended', `HTTP ${res.status}`);

    const postEndSelects = [
      ['sessions row', `sessions?id=eq.${s1}&select=id,code,destination_name`],
      ['session_locations', `session_locations?session_id=eq.${s1}&select=latitude,longitude`],
      ['session_music_state', `session_music_state?session_id=eq.${s1}&select=song_id`],
      ['session_route_proposals', `session_route_proposals?session_id=eq.${s1}&select=id`],
      ['session_participants roster', `session_participants?session_id=eq.${s1}&select=user_id`],
      ['partner users row', `users?id=eq.${A.id}&select=display_name`],
    ];
    for (const [name, path] of postEndSelects) {
      res = await client.pgSelect(config, B, path);
      check(`B direct select ${name} after end empty/denied`, emptyOrDenied(res),
        `HTTP ${res.status}, rows ${rowsOf(res)?.length ?? '-'}`);
    }

    for (const [label, user] of [['B', B], ['A', A]]) {
      const rt = new client.RealtimeClient(config, user);
      state.realtimeClients.push(rt);
      await rt.connect();
      join = await rt.join(topic, { private: true });
      check(`${label} private channel rejoin after end refused`,
        join.status === 'error', `join ${join.status} ${join.reason}`);
      rt.close();
    }

    res = await api('PATCH', `/api/sessions/${s2}/end`, A, {});
    check('A ends waiting session2', res.status === 200, `HTTP ${res.status}`);
    state.ended2 = res.status === 200;
    res = await api('POST', '/api/sessions/join', C, { displayName: 'Idor Outsider', code: state.code2 });
    check('C joins ended session with its old code denied, no session id leaked',
      res.status === 404 && !res.json?.sessionId, `HTTP ${res.status}`);

    // ── Phase 2: group session (A host, B+C members, D outsider) ──
    group('Phase 2: group leave/transfer/lock/rotate + old-app gate');
    const GROUP = { clientCapabilities: ['group_sessions_v1'] };
    res = await api('POST', '/api/sessions/create', A,
      { displayName: 'Idor Driver A', maxParticipants: 5 });
    check('A create group without capability refused UPDATE_REQUIRED, no session leaked',
      res.status === 426 && res.json?.code === 'UPDATE_REQUIRED' && !res.json?.sessionId,
      `HTTP ${res.status}`);
    res = await api('POST', '/api/sessions/create', A,
      { displayName: 'Idor Driver A', maxParticipants: 5, ...GROUP });
    setupCheck('A creates group session3 (max 5, host, unlocked)',
      res.status === 201 && res.json?.sessionId && res.json?.maxParticipants === 5 &&
        res.json?.hostId === A.id && res.json?.joinsLocked === false,
      `HTTP ${res.status}`);
    state.session3 = res.json.sessionId;
    state.code3 = res.json.code;
    secrets.push(state.code3);
    const s3 = state.session3;

    res = await api('POST', '/api/sessions/join', D,
      { displayName: 'Idor Outsider D', code: state.code3 });
    check('D old-app join into group refused UPDATE_REQUIRED, no session/destination leaked',
      res.status === 426 && res.json?.code === 'UPDATE_REQUIRED' &&
        !res.json?.sessionId && !res.json?.destinationName && !res.json?.participants,
      `HTTP ${res.status}`);
    res = await api('POST', '/api/sessions/join', B,
      { displayName: 'Idor Driver B', code: state.code3, ...GROUP });
    setupCheck('B joins group (roster 2, host A)',
      res.status === 200 && res.json?.participants?.length === 2 && res.json?.hostId === A.id,
      `HTTP ${res.status}`);
    res = await api('POST', '/api/sessions/join', C,
      { displayName: 'Idor Driver C', code: state.code3, ...GROUP });
    setupCheck('C joins group as member 3 (roster 3)',
      res.status === 200 && res.json?.participants?.length === 3,
      `HTTP ${res.status}`);

    // ── Phase 3A: group music lease + group Pro ─────────────────
    // Member 3 (C) selects: snapshot authority must be C (selector
    // lease), readable by the group, invisible to outsider D.
    res = await api('POST', `/api/sessions/${s3}/music-state`, C, {
      eventId: 'idor-group-music-c1',
      songId: 'idor-group-song',
      positionMs: 2000,
      isPlaying: true,
      startAtServerMs: null,
      expectedRevision: 0,
      playbackAuthorityUserId: C.id,
      songMetadata: { id: 'idor-group-song', title: 'Group Song', artist: 'Idor', source: 'audius' },
    });
    setupCheck('C (member 3) posts music-state as selector/lease holder',
      res.status === 200 && res.json?.state?.playbackAuthorityUserId === C.id,
      `HTTP ${res.status}, authority ${shortId(res.json?.state?.playbackAuthorityUserId)}`);
    res = await api('GET', `/api/sessions/${s3}/music-state`, B);
    check('B reads group music-state with C as lease holder',
      res.status === 200 && res.json?.state?.playbackAuthorityUserId === C.id,
      `HTTP ${res.status}`);
    res = await api('GET', `/api/sessions/${s3}/music-state`, D);
    check('D (outsider) GET group music-state denied', res.status === 403,
      `HTTP ${res.status}`);
    res = await api('POST', `/api/sessions/${s3}/music-state`, D, {
      eventId: 'idor-group-music-d1',
      songId: 'pwned',
      positionMs: 0,
      isPlaying: true,
      startAtServerMs: null,
      expectedRevision: 1,
      playbackAuthorityUserId: D.id,
      songMetadata: { id: 'pwned', title: 'Pwned', artist: 'D', source: 'audius' },
    });
    check('D (outsider) POST group music-state denied (no lease theft)',
      res.status === 403, `HTTP ${res.status}`);
    // Claiming an outsider as authority must not install them:
    // backend resolves authority to a participant (the actor).
    res = await api('POST', `/api/sessions/${s3}/music-state`, B, {
      eventId: 'idor-group-music-b1',
      songId: 'idor-group-song',
      positionMs: 3000,
      isPlaying: true,
      startAtServerMs: null,
      expectedRevision: 1,
      playbackAuthorityUserId: D.id,
      songMetadata: { id: 'idor-group-song', title: 'Group Song', artist: 'Idor', source: 'audius' },
    });
    check('B claiming outsider D as authority resolves to participant B',
      res.status === 200 && res.json?.state?.playbackAuthorityUserId === B.id,
      `HTTP ${res.status}, authority ${shortId(res.json?.state?.playbackAuthorityUserId)}`);
    res = await api('GET', `/api/sessions/${s3}/pro-grant`, C);
    check('C (member 3) pro-grant answered for the group (shape, no leak)',
      res.status === 200 && typeof res.json?.granted === 'boolean' &&
        ['self', 'partner', 'group', 'grace', 'pre-launch', 'none'].includes(res.json?.source),
      `HTTP ${res.status}, source ${res.json?.source}`);
    res = await api('GET', `/api/sessions/${s3}/pro-grant`, D);
    check('D (outsider) pro-grant denied (grace never grants outsiders)',
      res.status === 403 && !res.json?.granted, `HTTP ${res.status}`);
    // Grace table is backend-only: no client read/write, member or not.
    res = await client.pgSelect(config, C,
      `session_pro_grace?session_id=eq.${s3}&select=payer_user_id,expires_at_ms`);
    check('C direct select session_pro_grace empty/denied (fail-closed RLS)',
      emptyOrDenied(res), `HTTP ${res.status}, rows ${rowsOf(res)?.length ?? '-'}`);
    res = await client.pgInsert(config, D, 'session_pro_grace', {
      session_id: s3, payer_user_id: D.id,
      expires_at_ms: Date.now() + 48 * 60 * 60 * 1000,
    });
    check('D direct insert session_pro_grace denied (cannot forge grace)',
      writeDenied(res), `HTTP ${res.status}`);
    res = await client.pgInsert(config, C, 'session_pro_grace', {
      session_id: s3, payer_user_id: C.id,
      expires_at_ms: Date.now() + 48 * 60 * 60 * 1000,
    });
    check('C (member) direct insert session_pro_grace denied (backend-only)',
      writeDenied(res), `HTTP ${res.status}`);

    // Member boundaries: lock/rotate/end-for-all are host-only.
    res = await api('POST', `/api/sessions/${s3}/join-lock`, B, { locked: true });
    check('B (member) join-lock denied NOT_HOST',
      res.status === 403 && res.json?.code === 'NOT_HOST', `HTTP ${res.status}`);
    res = await api('POST', `/api/sessions/${s3}/code/rotate`, B, {});
    check('B (member) code rotate denied NOT_HOST',
      res.status === 403 && res.json?.code === 'NOT_HOST', `HTTP ${res.status}`);
    res = await api('PATCH', `/api/sessions/${s3}/end`, B, {});
    check('B (member) end-for-all denied NOT_HOST (must leave instead)',
      res.status === 403 && res.json?.code === 'NOT_HOST', `HTTP ${res.status}`);
    res = await api('POST', `/api/sessions/${s3}/decision`, B, { action: 'end_now' });
    check('B (member) decision end_now denied NOT_HOST (no bypass)',
      res.status === 403 && res.json?.code === 'NOT_HOST', `HTTP ${res.status}`);
    // S28: extend / schedule-end are host-only too.
    res = await api('POST', `/api/sessions/${s3}/decision`, B, { action: 'keep_6h' });
    check('B (member) decision keep_6h denied NOT_HOST (S28)',
      res.status === 403 && res.json?.code === 'NOT_HOST', `HTTP ${res.status}`);
    res = await api('POST', `/api/sessions/${s3}/decision`, C, { action: 'end_1h' });
    check('C (member) decision end_1h denied NOT_HOST (S28)',
      res.status === 403 && res.json?.code === 'NOT_HOST', `HTTP ${res.status}`);
    res = await api('POST', `/api/sessions/${s3}/leave`, D, {});
    check('D (outsider) leave denied NOT_PARTICIPANT',
      res.status === 403 && res.json?.code === 'NOT_PARTICIPANT', `HTTP ${res.status}`);

    // Host locks: new joins refused, existing rejoin still works.
    res = await api('POST', `/api/sessions/${s3}/join-lock`, A, { locked: true });
    check('A (host) locks joins (roster returned for broadcast)',
      res.status === 200 && res.json?.joinsLocked === true &&
        res.json?.participants?.length === 3, `HTTP ${res.status}`);
    res = await api('POST', '/api/sessions/join', D,
      { displayName: 'Idor Outsider D', code: state.code3, ...GROUP });
    check('D join while locked refused JOINS_LOCKED, no session leaked',
      res.status === 403 && res.json?.code === 'JOINS_LOCKED' && !res.json?.sessionId,
      `HTTP ${res.status}`);
    res = await api('POST', '/api/sessions/join', B,
      { displayName: 'Idor Driver B', code: state.code3, ...GROUP });
    check('B rejoin while locked still works (existing member)',
      res.status === 200 && res.json?.rejoined === true && res.json?.joinsLocked === true,
      `HTTP ${res.status}`);

    // Host rotates: old code dies, lock state survives rotation.
    const oldCode3 = state.code3;
    res = await api('POST', `/api/sessions/${s3}/code/rotate`, A, {});
    check('A (host) rotates code (new code, still locked)',
      res.status === 200 && res.json?.code && res.json.code !== oldCode3 &&
        res.json?.joinsLocked === true, `HTTP ${res.status}`);
    state.code3 = res.json.code;
    secrets.push(state.code3);
    res = await api('POST', '/api/sessions/join', D,
      { displayName: 'Idor Outsider D', code: oldCode3, ...GROUP });
    check('D join with rotated-out code denied 404, no session leaked',
      res.status === 404 && !res.json?.sessionId, `HTTP ${res.status}`);
    res = await api('POST', '/api/sessions/join', D,
      { displayName: 'Idor Outsider D', code: state.code3, ...GROUP });
    check('D join with new code while locked refused JOINS_LOCKED',
      res.status === 403 && res.json?.code === 'JOINS_LOCKED', `HTTP ${res.status}`);

    res = await api('POST', `/api/sessions/${s3}/join-lock`, A, { locked: false });
    check('A (host) unlocks joins', res.status === 200 && res.json?.joinsLocked === false,
      `HTTP ${res.status}`);
    res = await api('POST', '/api/sessions/join', D,
      { displayName: 'Idor Outsider D', code: state.code3, ...GROUP });
    setupCheck('D joins group as member 4 after unlock (roster 4)',
      res.status === 200 && res.json?.participants?.length === 4, `HTTP ${res.status}`);

    // Member leave: own rows gone, drive continues, access ends.
    res = await client.pgInsert(config, D, 'session_locations', {
      session_id: s3, user_id: D.id, latitude: 12.37, longitude: 56.8,
      updated_at: new Date().toISOString(),
    });
    setupCheck('D writes own location row in group', res.status === 201, `HTTP ${res.status}`);
    res = await api('POST', `/api/sessions/${s3}/leave`, D, {});
    check('D leaves group (roster 3 remains, host still A, not ended)',
      res.status === 200 && res.json?.left === true && res.json?.ended === false &&
        res.json?.hostId === A.id && res.json?.participants?.length === 3 &&
        !res.json.participants.some((p) => p.userId === D.id),
      `HTTP ${res.status}`);
    res = await api('GET', `/api/sessions/${s3}`, D);
    check('D GET group after leaving denied', res.status === 403, `HTTP ${res.status}`);
    res = await client.pgSelect(config, B,
      `session_locations?session_id=eq.${s3}&user_id=eq.${D.id}&select=user_id`);
    check('D location row deleted on leave', rowsOf(res)?.length === 0,
      `rows ${rowsOf(res)?.length}`);
    res = await api('POST', `/api/sessions/${s3}/leave`, D, {});
    check('D leave retry denied NOT_PARTICIPANT (already left)',
      res.status === 403 && res.json?.code === 'NOT_PARTICIPANT', `HTTP ${res.status}`);

    res = await api('GET', `/api/sessions/${s3}/music-state`, D);
    check('D GET group music-state after leaving denied', res.status === 403,
      `HTTP ${res.status}`);
    res = await api('GET', `/api/sessions/${s3}/pro-grant`, D);
    check('D pro-grant after leaving denied (ex-member, grace does not follow)',
      res.status === 403, `HTTP ${res.status}`);

    // Host leave: transfer to longest-present member (B).
    res = await api('POST', `/api/sessions/${s3}/leave`, A, {});
    check('A (host) leaves: hostTransferred to B (longest-present), drive continues',
      res.status === 200 && res.json?.wasHost === true &&
        res.json?.hostTransferred === true && res.json?.newHostId === B.id &&
        res.json?.hostId === B.id && res.json?.ended === false &&
        res.json?.participants?.length === 2 &&
        res.json.participants[0].userId === B.id &&
        res.json.participants[0].role === 'host' &&
        res.json.participants[0].colorIndex === 0,
      `HTTP ${res.status}`);
    res = await api('GET', `/api/sessions/${s3}`, B);
    check('B GET after transfer: hostId B, legacy partner mirror is C, still active',
      res.status === 200 && res.json?.status === 'active' &&
        res.json?.hostId === B.id && res.json?.creatorId === B.id &&
        res.json?.partnerId === C.id, `HTTP ${res.status}`);
    res = await api('GET', `/api/sessions/${s3}`, A);
    check('A GET group after leaving denied', res.status === 403, `HTTP ${res.status}`);
    res = await api('POST', `/api/sessions/${s3}/join-lock`, B, { locked: true });
    check('B (new host) can lock joins', res.status === 200 && res.json?.joinsLocked === true,
      `HTTP ${res.status}`);

    // Remaining member leaves, then last member leaving ends it.
    res = await api('POST', `/api/sessions/${s3}/leave`, C, {});
    check('C leaves group (B alone, not ended)',
      res.status === 200 && res.json?.ended === false &&
        res.json?.participants?.length === 1, `HTTP ${res.status}`);
    res = await api('POST', `/api/sessions/${s3}/leave`, B, {});
    check('B (last member) leaves: session ended, empty roster',
      res.status === 200 && res.json?.ended === true &&
        res.json?.participants?.length === 0, `HTTP ${res.status}`);
    state.ended3 = res.status === 200 && res.json?.ended === true;

    // ── Bounded session-code guessing (last: burns join budget) ───
    group('Session-code guessing: bounded rate-limit check');
    const guesses = guard.deterministicGuessCodes(config.guessAttempts, [state.code1, state.code2, state.code3]);
    const statuses = [];
    for (const code of guesses) {
      res = await api('POST', '/api/sessions/join', C, { displayName: 'Idor Outsider', code });
      statuses.push(res.status);
    }
    const okCount = statuses.filter((s) => s === 200 || s === 201).length;
    const limitedCount = statuses.filter((s) => s === 429).length;
    const notFoundCount = statuses.filter((s) => s === 404).length;
    check(`none of ${guesses.length} guessed codes joined a session`, okCount === 0,
      `joined ${okCount}`);
    check('join rate limiter engages within bounded guesses (429 seen)',
      limitedCount > 0,
      `${limitedCount} x 429, ${notFoundCount} x 404 of ${guesses.length}` +
        (config.guessAttempts < guard.DEFAULT_GUESS_ATTEMPTS
          ? ' (attempts below default 32: raise IDOR_JOIN_GUESS_ATTEMPTS if inconclusive)'
          : ''));
    check('every non-limited guess is a plain 404 (no oracle)',
      notFoundCount + limitedCount === guesses.length,
      `statuses ${[...new Set(statuses)].join(',')}`);
  } catch (err) {
    if (!(err instanceof SetupError)) {
      check('run completed without abort', false,
        guard.redact(err && err.message ? err.message : String(err), secrets));
    }
  } finally {
    // ── Cleanup (best effort; never masks check results) ──────────
    for (const rt of state.realtimeClients) rt.close();
    try {
      if (state.A && state.session1 && !state.ended1) {
        await api('PATCH', `/api/sessions/${state.session1}/end`, state.A, {});
      }
      if (state.A && state.session2 && !state.ended2) {
        await api('PATCH', `/api/sessions/${state.session2}/end`, state.A, {});
      }
      if (state.B && state.session3 && !state.ended3) {
        await api('PATCH', `/api/sessions/${state.session3}/end`, state.B, {});
      }
      if (config.serviceRoleKey) {
        for (const sessionId of [state.session1, state.session2, state.session3]) {
          if (sessionId) {
            await client.pgDelete(config, 'service', `sessions?id=eq.${sessionId}`);
          }
        }
        for (const label of ['A', 'B', 'C', 'D']) {
          const user = state[label];
          if (!user) continue;
          await client.pgDelete(config, 'service', `pro_entitlements?user_id=eq.${user.id}`);
          await client.pgDelete(config, 'service', `users?id=eq.${user.id}`);
          await client.adminDeleteUser(config, user.id);
        }
        console.log('\ncleanup: staging sessions/users deleted via service role.');
      } else {
        for (const label of ['A', 'B', 'C', 'D']) {
          if (state[label]) await client.signOut(config, state[label].accessToken);
        }
        console.log(
          '\ncleanup: sessions ended; anonymous users remain in the throwaway ' +
            'staging project (set IDOR_STAGING_SUPABASE_SERVICE_ROLE_KEY for full cleanup).'
        );
      }
    } catch {
      console.log('\ncleanup: best-effort cleanup hit an error; check the staging project manually.');
    }
  }

  const passed = results.filter((r) => r.pass).length;
  const failed = results.length - passed;
  console.log(`\n${passed} passed, ${failed} failed, ${results.length} total.`);
  if (failed > 0) {
    console.log('Failures:');
    for (const row of results.filter((r) => !r.pass)) {
      console.log(`  [${row.group}] ${row.name}${row.detail ? ` (${row.detail})` : ''}`);
    }
    if (results.some((r) => !r.pass && /HTTP 429/.test(r.detail) && !/guessing/.test(r.group))) {
      console.log(
        'Hint: a 429 outside the guessing check usually means a previous run ' +
          'within the last minute consumed the rate-limit budget. Wait 60s and re-run.'
      );
    }
  }
  return failed === 0 ? 0 : 1;
}

if (require.main === module) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(guard.redact(`fatal: ${err && err.message ? err.message : err}`, secrets));
      process.exit(1);
    });
}
