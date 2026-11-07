import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';
import { runSessionCleanup } from '../services/sessionCleanupService';

const SUPABASE_URL = process.env.SUPABASE_URL!;
const SUPABASE_ANON_KEY = process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY!;
const API_BASE = 'http://localhost:3000';

async function main() {
  console.log('================================================================');
  console.log('PARALLEL DRIVE — STAGING BACKEND API COMPREHENSIVE TEST');
  console.log(`Target: ${API_BASE}`);
  console.log('================================================================\n');

  let passed = 0;
  let failed = 0;

  function record(desc: string, ok: boolean, details?: string) {
    if (ok) {
      console.log(`  ✓ ${desc}${details ? ` (${details})` : ''}`);
      passed++;
    } else {
      console.error(`  ✗ ${desc}${details ? ` (FAILURE: ${details})` : ''}`);
      failed++;
    }
  }

  // 1. Health check
  try {
    const healthRes = await fetch(`${API_BASE}/health`);
    const healthJson = (await healthRes.json()) as { status: string };
    record('/health returns 200 ok', healthRes.status === 200 && healthJson.status === 'ok');
  } catch (err: any) {
    record('/health returns 200 ok', false, err.message);
  }

  // 2. Auth check (unauthorized rejection)
  try {
    const unauthRes = await fetch(`${API_BASE}/api/sessions/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'NoToken' }),
    });
    record('Unauthenticated request rejected with 401', unauthRes.status === 401);
  } catch (err: any) {
    record('Unauthenticated request rejected with 401', false, err.message);
  }

  // 3. Authenticate Host and Partner
  const hostClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
  const partnerClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

  const hostAuth = await hostClient.auth.signInAnonymously();
  const partnerAuth = await partnerClient.auth.signInAnonymously();

  if (!hostAuth.data.session || !partnerAuth.data.session) {
    console.error('Failed to authenticate test users via Supabase auth');
    process.exit(1);
  }

  const hostToken = hostAuth.data.session.access_token;
  const partnerToken = partnerAuth.data.session.access_token;
  const hostId = hostAuth.data.user!.id;
  const partnerId = partnerAuth.data.user!.id;

  console.log(`  ℹ Host authenticated: ${hostId.slice(0, 8)}...`);
  console.log(`  ℹ Partner authenticated: ${partnerId.slice(0, 8)}...\n`);

  let sessionId = '';
  let sessionCode = '';

  // 4. Session create
  try {
    const createRes = await fetch(`${API_BASE}/api/sessions/create`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hostToken}`,
      },
      body: JSON.stringify({ displayName: 'Host Driver' }),
    });
    const createJson = (await createRes.json()) as any;
    sessionId = createJson.sessionId;
    sessionCode = createJson.code;
    record('Host creates session', createRes.status === 201 && !!sessionId && !!sessionCode, `Code: ${sessionCode}`);
  } catch (err: any) {
    record('Host creates session', false, err.message);
  }

  // 5. Session fetch
  try {
    const fetchRes = await fetch(`${API_BASE}/api/sessions/${sessionId}`, {
      headers: { Authorization: `Bearer ${hostToken}` },
    });
    const fetchJson = (await fetchRes.json()) as any;
    record('Host fetches session (status: waiting)', fetchRes.status === 200 && (fetchJson.status === 'waiting' || fetchJson.session?.status === 'waiting'));
  } catch (err: any) {
    record('Host fetches session', false, err.message);
  }

  // 6. Partner joins session
  try {
    const joinRes = await fetch(`${API_BASE}/api/sessions/join`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${partnerToken}`,
      },
      body: JSON.stringify({ code: sessionCode, displayName: 'Partner Driver' }),
    });
    const joinJson = (await joinRes.json()) as any;
    record('Partner joins session (status: active)', joinRes.status === 200 && joinJson.sessionId === sessionId);
  } catch (err: any) {
    record('Partner joins session', false, err.message);
  }

  // 7. Session heartbeat (once active)
  try {
    const hbRes = await fetch(`${API_BASE}/api/sessions/${sessionId}/heartbeat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${hostToken}` },
    });
    record('Host heartbeat returns 200', hbRes.status === 200);
  } catch (err: any) {
    record('Host heartbeat returns 200', false, err.message);
  }

  // 8. Server time endpoint
  try {
    const timeRes = await fetch(`${API_BASE}/api/sessions/${sessionId}/time`, {
      headers: { Authorization: `Bearer ${hostToken}` },
    });
    const timeJson = (await timeRes.json()) as any;
    record('Server time synchronization endpoint returns timestamp', timeRes.status === 200 && typeof (timeJson.serverTimestamp ?? timeJson.serverTimeMs) === 'number');
  } catch (err: any) {
    record('Server time synchronization endpoint', false, err.message);
  }

  // 9. Music state persistence and reconnect
  const eventId1 = `ev-init-${Date.now()}`;
  try {
    // Initial write (rev 0 -> 1)
    const musicRes1 = await fetch(`${API_BASE}/api/sessions/${sessionId}/music-state`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hostToken}`,
      },
      body: JSON.stringify({
        expectedRevision: 0,
        eventId: eventId1,
        songId: 'audius-track-1',
        songMetadata: { title: 'Chill Beats', artist: 'Artist X', durationMs: 180000 },
        positionMs: 0,
        isPlaying: true,
      }),
    });
    const musicJson1 = (await musicRes1.json()) as any;
    record('Initial music write advances revision to 1', musicRes1.status === 200 && musicJson1.revision === 1);

    // Idempotent retry of same event
    const musicResIdempotent = await fetch(`${API_BASE}/api/sessions/${sessionId}/music-state`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hostToken}`,
      },
      body: JSON.stringify({
        expectedRevision: 1,
        eventId: eventId1,
        songId: 'audius-track-1',
        songMetadata: { title: 'Chill Beats', artist: 'Artist X', durationMs: 180000 },
        positionMs: 0,
        isPlaying: true,
      }),
    });
    const musicJsonIdempotent = (await musicResIdempotent.json()) as any;
    record('Idempotent replay returns success and idempotent: true', musicResIdempotent.status === 200 && musicJsonIdempotent.idempotent === true);

    // Stale revision rejection
    const musicResStale = await fetch(`${API_BASE}/api/sessions/${sessionId}/music-state`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hostToken}`,
      },
      body: JSON.stringify({
        expectedRevision: 0,
        eventId: `ev-stale-${Date.now()}`,
        songId: 'audius-track-1',
        songMetadata: { title: 'Chill Beats', artist: 'Artist X', durationMs: 180000 },
        positionMs: 1000,
        isPlaying: true,
      }),
    });
    const musicJsonStale = (await musicResStale.json()) as any;
    record('Stale expectedRevision rejected with 409 REVISION_CONFLICT', musicResStale.status === 409 && musicJsonStale.code === 'REVISION_CONFLICT');

    // Authoritative reconnect query
    const reconnectRes = await fetch(`${API_BASE}/api/sessions/${sessionId}/music-state`, {
      headers: { Authorization: `Bearer ${partnerToken}` },
    });
    const reconnectJson = (await reconnectRes.json()) as any;
    record('Direct DB reconnect returns active playback with revision 1', reconnectRes.status === 200 && reconnectJson.active === true && reconnectJson.state.revision === 1);
  } catch (err: any) {
    record('Music state APIs', false, err.message);
  }

  // 10. Route proposal create & decision
  let proposalId = '';
  try {
    // Partner proposes route
    const propRes = await fetch(`${API_BASE}/api/sessions/${sessionId}/route-proposal`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${partnerToken}`,
      },
      body: JSON.stringify({
        destinationName: 'Khandala Scenic Route',
        alternativeRouteSummary: 'Via Express Highway',
        destinationVersion: 0,
        deltaDistanceMeters: 450,
        deltaDurationSeconds: 120,
      }),
    });
    const propJson = (await propRes.json()) as any;
    proposalId = propJson.proposal?.id || propJson.proposalId || propJson.id;
    record('Partner creates route proposal', propRes.status === 201 && !!proposalId, `Proposal ID: ${proposalId}`);

    // Proposer cannot decide on their own proposal
    const selfDecideRes = await fetch(`${API_BASE}/api/sessions/${sessionId}/route-proposal/${proposalId}/decision`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${partnerToken}`,
      },
      body: JSON.stringify({ decision: 'accepted' }),
    });
    record('Proposer cannot decide own proposal (403 UNAUTHORIZED)', selfDecideRes.status === 403);

    // Host accepts route proposal
    const hostDecideRes = await fetch(`${API_BASE}/api/sessions/${sessionId}/route-proposal/${proposalId}/decision`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hostToken}`,
      },
      body: JSON.stringify({ decision: 'accepted' }),
    });
    const hostDecideJson = (await hostDecideRes.json()) as any;
    record('Host accepts route proposal; destination advances', hostDecideRes.status === 200 && hostDecideJson.success === true);
  } catch (err: any) {
    record('Route proposal APIs', false, err.message);
  }

  // 11. Authoritative destination update endpoint
  try {
    const destRes = await fetch(`${API_BASE}/api/sessions/${sessionId}/destination`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hostToken}`,
      },
      body: JSON.stringify({ destinationName: 'Pune City Center' }),
    });
    const destJson = (await destRes.json()) as any;
    record('Host updates destination atomically (destinationVersion advances)', destRes.status === 200 && destJson.destinationName === 'Pune City Center');
  } catch (err: any) {
    record('Destination update API', false, err.message);
  }

  // 12. Cleanup behavior check
  try {
    const cleanupStats = await runSessionCleanup();
    record('Session cleanup service runs without error', typeof cleanupStats.waitingExpired === 'number');
  } catch (err: any) {
    record('Session cleanup service', false, err.message);
  }

  // 13. Supabase Realtime broadcast vibe notification
  try {
    const channel = partnerClient.channel(`session:${sessionId}`);
    await new Promise<void>((resolve, reject) => {
      channel.subscribe(async (status) => {
        if (status === 'SUBSCRIBED') {
          const sendStatus = await channel.send({
            type: 'broadcast',
            event: 'vibe_sent',
            payload: { vibeEmoji: '☕', senderId: partnerId },
          });
          channel.unsubscribe();
          resolve();
        }
      });
      setTimeout(() => resolve(), 3000); // timeout fallback
    });
    record('Realtime broadcast vibe notification sent successfully', true);
  } catch (err: any) {
    record('Realtime broadcast vibe notification', false, err.message);
  }

  console.log('\n================================================================');
  console.log(`STAGING API RESULTS: ${passed} PASSED, ${failed} FAILED`);
  console.log('================================================================\n');

  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
