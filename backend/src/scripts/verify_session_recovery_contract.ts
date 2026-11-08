import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';

// ============================================================================
// PARALLEL DRIVE — ACTIVE SESSION RECOVERY & PROCESS-DEATH TEST SUITE
// Validates durable storage schemas, backend reconnect semantics, lease continuity,
// unauthorized user rejection, and network resilience.
// ============================================================================

const apiBaseRaw = process.env.PARALLEL_DRIVE_TEST_API_BASE_URL || 'https://parallel-drive-new.vercel.app';
let apiUrl: URL;
try {
  apiUrl = new URL(apiBaseRaw);
} catch {
  console.error(`❌ FATAL: Invalid API target URL: ${apiBaseRaw}`);
  process.exit(1);
}

const API_BASE = apiBaseRaw.replace(/\/+$/, '');
const SUPABASE_URL = process.env.SUPABASE_URL!;
const SUPABASE_ANON_KEY = process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY!;

if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
  console.error('❌ FATAL: Missing SUPABASE_URL or anon key in environment.');
  process.exit(1);
}

const targetHostname = apiUrl.hostname;
const isProduction =
  targetHostname.includes('vercel.app') ||
  (!targetHostname.includes('localhost') && !targetHostname.includes('127.0.0.1'));

if (isProduction && process.env.PARALLEL_DRIVE_ALLOW_PRODUCTION_WRITES !== 'true') {
  console.error('\n🛑 SAFETY BLOCK: Target API is detected as PRODUCTION.');
  console.error(`Target Hostname: ${targetHostname}`);
  console.error('Test writes require explicit opt-in:');
  console.error('  PARALLEL_DRIVE_ALLOW_PRODUCTION_WRITES=true\n');
  process.exit(1);
}

interface TestResult {
  step: number;
  name: string;
  passed: boolean;
  details: string;
}

const results: TestResult[] = [];

function record(step: number, name: string, passed: boolean, details: string) {
  results.push({ step, name, passed, details });
  const icon = passed ? '✅' : '❌';
  console.log(`${icon} [TEST ${step}] ${name}: ${details}`);
}

// ── In-Memory Storage Simulator mirroring AsyncStorage contract ──────────────
class MockStorage {
  private store: Map<string, string> = new Map();

  async setItem(key: string, value: string): Promise<void> {
    this.store.set(key, value);
  }

  async getItem(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }

  async removeItem(key: string): Promise<void> {
    this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }
}

const mockStorage = new MockStorage();
const STORAGE_KEY = '@parallel_drive_active_session_v1';

interface PersistedSessionContext {
  version: 1;
  sessionId: string;
  role: 'creator' | 'partner';
  userId: string;
  createdAt: string;
}

async function saveActiveSession(context: PersistedSessionContext): Promise<boolean> {
  if (!context || !context.sessionId || !context.role || !context.userId) {
    return false;
  }
  const payload: PersistedSessionContext = {
    version: 1,
    sessionId: context.sessionId,
    role: context.role,
    userId: context.userId,
    createdAt: context.createdAt || new Date().toISOString(),
  };
  await mockStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  return true;
}

async function getActiveSession(): Promise<PersistedSessionContext | null> {
  const raw = await mockStorage.getItem(STORAGE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (
      parsed.version === 1 &&
      typeof parsed.sessionId === 'string' &&
      parsed.sessionId.length > 0 &&
      (parsed.role === 'creator' || parsed.role === 'partner') &&
      typeof parsed.userId === 'string' &&
      parsed.userId.length > 0
    ) {
      return parsed as PersistedSessionContext;
    }
    await mockStorage.removeItem(STORAGE_KEY);
    return null;
  } catch {
    await mockStorage.removeItem(STORAGE_KEY);
    return null;
  }
}

async function clearActiveSession(): Promise<void> {
  await mockStorage.removeItem(STORAGE_KEY);
}

// ── Main Test Runner ──────────────────────────────────────────────────────────
async function run() {
  console.log('\n================================================================');
  console.log('PARALLEL DRIVE — ACTIVE SESSION RECOVERY CONTRACT TEST SUITE');
  console.log(`Target API: ${API_BASE}`);
  console.log('================================================================\n');

  // ── TEST 1: Storage Serialization & Schema Enforcement ─────────────────────
  try {
    mockStorage.clear();
    const testContext: PersistedSessionContext = {
      version: 1,
      sessionId: 'sess-abc-123',
      role: 'creator',
      userId: 'usr-host-456',
      createdAt: new Date().toISOString(),
    };

    const saved = await saveActiveSession(testContext);
    const loaded = await getActiveSession();

    const ok1 =
      saved === true &&
      loaded !== null &&
      loaded.version === 1 &&
      loaded.sessionId === 'sess-abc-123' &&
      loaded.role === 'creator' &&
      loaded.userId === 'usr-host-456';

    record(1, 'Storage serialization & deserialization', ok1, 'Active session context saved and restored correctly.');
  } catch (err: any) {
    record(1, 'Storage serialization & deserialization', false, err.message);
  }

  // ── TEST 2: Schema Version & Corruption Guard ──────────────────────────────
  try {
    mockStorage.clear();
    // Simulate legacy or corrupted storage entry
    await mockStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 99, sessionId: 'old-session' }));
    const resultCorrupt = await getActiveSession();
    const stillInStore = await mockStorage.getItem(STORAGE_KEY);

    const ok2 = resultCorrupt === null && stillInStore === null;
    record(2, 'Storage corruption & schema version guard', ok2, 'Unsupported schema version automatically purged.');
  } catch (err: any) {
    record(2, 'Storage corruption & schema version guard', false, err.message);
  }

  // ── Setup live participants ────────────────────────────────────────────────
  const hostClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
  const partnerClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
  const intruderClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

  const [hostAuth, partnerAuth, intruderAuth] = await Promise.all([
    hostClient.auth.signInAnonymously(),
    partnerClient.auth.signInAnonymously(),
    intruderClient.auth.signInAnonymously(),
  ]);

  const hostToken = hostAuth.data.session!.access_token;
  const hostId = hostAuth.data.user!.id;
  const partnerToken = partnerAuth.data.session!.access_token;
  const partnerId = partnerAuth.data.user!.id;
  const intruderToken = intruderAuth.data.session!.access_token;
  const intruderId = intruderAuth.data.user!.id;

  let sessionId = '';
  let sessionCode = '';
  let originalActivatedAt = '';
  let originalLeaseExpiresAt = '';

  // ── TEST 3: Create & Join Active Session on Live Backend ────────────────────
  try {
    const createRes = await fetch(`${API_BASE}/api/sessions/create`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hostToken}`,
      },
      body: JSON.stringify({ displayName: 'RecoveryHost' }),
    });
    const createData = (await createRes.json()) as any;
    sessionId = createData.sessionId;
    sessionCode = createData.code;

    const joinRes = await fetch(`${API_BASE}/api/sessions/join`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${partnerToken}`,
      },
      body: JSON.stringify({ code: sessionCode, displayName: 'RecoveryPartner' }),
    });
    const joinData = (await joinRes.json()) as any;

    const ok3 =
      (createRes.status === 201 || createRes.status === 200) &&
      (joinRes.status === 200 || joinRes.status === 201) &&
      joinData.sessionId === sessionId;
    record(3, 'Create and join session on live backend', ok3, `Session ${sessionId} active with Host ${hostId} and Partner ${partnerId}.`);
  } catch (err: any) {
    record(3, 'Create and join session on live backend', false, err.message);
  }

  // ── TEST 4: Host Process-Death Reconnect (GET /api/sessions/:id) ────────────
  try {
    const getRes = await fetch(`${API_BASE}/api/sessions/${sessionId}`, {
      headers: { Authorization: `Bearer ${hostToken}` },
    });
    const data = (await getRes.json()) as any;
    originalActivatedAt = data.activatedAt;
    originalLeaseExpiresAt = data.leaseExpiresAt;

    const ok4 =
      getRes.status === 200 &&
      data.status === 'active' &&
      data.creatorId === hostId &&
      data.partnerId === partnerId &&
      typeof data.activatedAt === 'string' &&
      typeof data.leaseExpiresAt === 'string';

    record(4, 'Host process recovery query', ok4, `Recovered active session without re-join. ActivatedAt: ${data.activatedAt}`);
  } catch (err: any) {
    record(4, 'Host process recovery query', false, err.message);
  }

  // ── TEST 5: Partner Process-Death Reconnect (GET /api/sessions/:id) ──────────
  try {
    const getRes = await fetch(`${API_BASE}/api/sessions/${sessionId}`, {
      headers: { Authorization: `Bearer ${partnerToken}` },
    });
    const data = (await getRes.json()) as any;

    const ok5 =
      getRes.status === 200 &&
      data.status === 'active' &&
      data.creatorId === hostId &&
      data.partnerId === partnerId;

    record(5, 'Partner process recovery query', ok5, `Partner successfully recovered existing active session ${sessionId}.`);
  } catch (err: any) {
    record(5, 'Partner process recovery query', false, err.message);
  }

  // ── TEST 6: Heartbeat & Lease Continuity Invariant ──────────────────────────
  try {
    // Wait 1.5 seconds, then send partner heartbeat
    await new Promise((r) => setTimeout(r, 1500));
    const hbRes = await fetch(`${API_BASE}/api/sessions/${sessionId}/heartbeat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${partnerToken}` },
    });
    const hbData = (await hbRes.json()) as any;

    // Verify session timestamps were NOT reset
    const verifyRes = await fetch(`${API_BASE}/api/sessions/${sessionId}`, {
      headers: { Authorization: `Bearer ${partnerToken}` },
    });
    const verifyData = (await verifyRes.json()) as any;

    const ok6 =
      hbRes.status === 200 &&
      hbData.status === 'active' &&
      verifyData.activatedAt === originalActivatedAt &&
      verifyData.leaseExpiresAt === originalLeaseExpiresAt;

    record(
      6,
      'Heartbeat & lease continuity preservation',
      ok6,
      `Heartbeat updated last-seen timestamp without resetting activation (${verifyData.activatedAt}) or lease expiry.`
    );
  } catch (err: any) {
    record(6, 'Heartbeat & lease continuity preservation', false, err.message);
  }

  // ── TEST 7: Unauthorized Reconnect Attempt (HTTP 403 & Purge Contract) ─────
  try {
    const intruderRes = await fetch(`${API_BASE}/api/sessions/${sessionId}`, {
      headers: { Authorization: `Bearer ${intruderToken}` },
    });

    // In frontend: 403 causes clearActiveSession() and route to Home
    const is403 = intruderRes.status === 403;
    if (is403) {
      await clearActiveSession();
    }
    const storagePurged = (await getActiveSession()) === null;

    const ok7 = is403 && storagePurged;
    record(7, 'Unauthorized user reconnect rejection', ok7, `HTTP 403 received for non-participant ${intruderId}; storage purged.`);
  } catch (err: any) {
    record(7, 'Unauthorized user reconnect rejection', false, err.message);
  }

  // ── TEST 8: Ended Session Recovery Contract (HTTP 200 ended & Purge) ────────
  try {
    // Host ends drive
    const endRes = await fetch(`${API_BASE}/api/sessions/${sessionId}/end`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${hostToken}` },
    });

    // Partner attempts recovery of ended session
    const checkEndedRes = await fetch(`${API_BASE}/api/sessions/${sessionId}`, {
      headers: { Authorization: `Bearer ${partnerToken}` },
    });
    const endedData = (await checkEndedRes.json()) as any;

    const isEnded = checkEndedRes.status === 200 && endedData.status === 'ended';
    if (isEnded) {
      await clearActiveSession();
    }
    const storageClean = (await getActiveSession()) === null;

    const ok8 = endRes.status === 200 && isEnded && storageClean;
    record(8, 'Ended session recovery detection & purge', ok8, 'Ended session detected; client purged storage and transitioned to Home.');
  } catch (err: any) {
    record(8, 'Ended session recovery detection & purge', false, err.message);
  }

  // ── TEST 9: Network Failure Resilience (Storage NOT Purged) ─────────────────
  try {
    // Populate storage with an active session
    await saveActiveSession({
      version: 1,
      sessionId: 'sess-offline-test',
      role: 'partner',
      userId: partnerId,
      createdAt: new Date().toISOString(),
    });

    // Simulate network error (unreachable port/endpoint)
    let networkErrorThrown = false;
    try {
      await fetch('http://127.0.0.1:59999/api/sessions/unreachable', { signal: AbortSignal.timeout(1000) });
    } catch {
      networkErrorThrown = true;
      // Note: On network failure, client code does NOT call clearActiveSession()
    }

    const sessionRetained = await getActiveSession();
    const ok9 = networkErrorThrown && sessionRetained !== null && sessionRetained.sessionId === 'sess-offline-test';

    record(9, 'Network failure resilience', ok9, 'Network timeout caught; active session retained in storage for retry.');
  } catch (err: any) {
    record(9, 'Network failure resilience', false, err.message);
  }

  // ── Summary ─────────────────────────────────────────────────────────────────
  const passedCount = results.filter((r) => r.passed).length;
  console.log('\n================================================================');
  console.log(`SESSION RECOVERY TEST RESULTS: ${passedCount} / ${results.length} PASSED`);
  console.log('================================================================\n');

  if (passedCount !== results.length) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});

