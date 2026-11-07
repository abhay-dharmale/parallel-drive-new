import { Redis } from '@upstash/redis';
import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

const ATOMIC_CAS_LUA_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if current then
  local success, parsed = pcall(cjson.decode, current)
  if success and parsed then
    local curRev = tonumber(parsed.revision) or 0
    local inRev = tonumber(ARGV[2]) or 0
    local curEventId = tostring(parsed.eventId or parsed.event_id or '')
    local inEventId = tostring(ARGV[3] or '')

    if curRev > inRev then
      return 0
    end
    if curRev == inRev and curEventId ~= inEventId and curEventId ~= '' then
      return 0
    end
  end
end

redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[4]))
return 1
`;

async function main() {
  console.log('================================================================');
  console.log('PARALLEL DRIVE — REAL UPSTASH REDIS CAS INTEGRATION TEST');
  console.log('Target: Upstash Redis REST API');
  console.log('================================================================\n');

  const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.UPSTASH_REDIS_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.UPSTASH_REDIS_TOKEN;

  if (!url || !token) {
    console.error('UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN must be set');
    process.exit(1);
  }

  const r = new Redis({ url, token });
  const testKey = `test:music-state:cas:${Date.now()}`;

  let passedCount = 0;
  let failedCount = 0;

  function record(num: number, desc: string, passed: boolean, details?: string) {
    if (passed) {
      passedCount++;
      console.log(`  ✓ Case ${num}: ${desc}`);
      if (details) console.log(`      Details: ${details}`);
    } else {
      failedCount++;
      console.error(`  ✗ Case ${num}: ${desc}`);
      if (details) console.error(`      Failure details: ${details}`);
    }
  }

  try {
    // 1. Initial write: Rev 4
    const stateRev4 = { sessionId: 's-test', revision: 4, eventId: 'ev-4', songId: 'song-4' };
    const resInit = await r.eval(
      ATOMIC_CAS_LUA_SCRIPT,
      [testKey],
      [JSON.stringify(stateRev4), 4, 'ev-4', 120]
    );
    record(1, 'Initial write Rev 4 accepted by atomic CAS', resInit === 1);

    // 2. Interleaving sequence:
    // Rev 5 starts delayed cache operation.
    // Rev 6 completes its cache operation first.
    // Rev 5 resumes and attempts write.
    // Cache must remain at Rev 6.
    const stateRev5 = { sessionId: 's-test', revision: 5, eventId: 'ev-5', songId: 'song-5' };
    const stateRev6 = { sessionId: 's-test', revision: 6, eventId: 'ev-6', songId: 'song-6' };

    // Rev 6 completes
    const resRev6 = await r.eval(
      ATOMIC_CAS_LUA_SCRIPT,
      [testKey],
      [JSON.stringify(stateRev6), 6, 'ev-6', 120]
    );

    // Rev 5 resumes
    const resRev5 = await r.eval(
      ATOMIC_CAS_LUA_SCRIPT,
      [testKey],
      [JSON.stringify(stateRev5), 5, 'ev-5', 120]
    );

    // Read back state from Redis
    const currentVal = await r.get<any>(testKey);
    const parsedVal = typeof currentVal === 'string' ? JSON.parse(currentVal) : currentVal;

    record(
      2,
      'Interleaving sequence: Rev 6 completes before delayed Rev 5 resumes; Rev 5 rejected (0), cache stays at Rev 6',
      resRev6 === 1 && resRev5 === 0 && parsedVal?.revision === 6 && parsedVal?.eventId === 'ev-6',
      `Rev 6 apply: ${resRev6}, Rev 5 apply: ${resRev5}, Stored Rev: ${parsedVal?.revision}, Event: ${parsedVal?.eventId}`
    );

    // 3. Lower revision rejection: Rev 2 attempted against Rev 6
    const stateRev2 = { sessionId: 's-test', revision: 2, eventId: 'ev-2', songId: 'song-2' };
    const resRev2 = await r.eval(
      ATOMIC_CAS_LUA_SCRIPT,
      [testKey],
      [JSON.stringify(stateRev2), 2, 'ev-2', 120]
    );
    record(3, 'Lower revision (2 vs 6) rejected by CAS', resRev2 === 0);

    // 4. Equal revision with DIFFERENT event ID:
    // Attempt Rev 6 with 'ev-different' against existing Rev 6 with 'ev-6'
    const stateRev6Diff = { sessionId: 's-test', revision: 6, eventId: 'ev-diff', songId: 'song-diff' };
    const resRev6Diff = await r.eval(
      ATOMIC_CAS_LUA_SCRIPT,
      [testKey],
      [JSON.stringify(stateRev6Diff), 6, 'ev-diff', 120]
    );
    record(4, 'Equal revision (6 == 6) with DIFFERENT event ID rejected by CAS', resRev6Diff === 0);

    // 5. Equal revision with SAME event ID (identical retry):
    // Attempt Rev 6 with 'ev-6'
    const resRev6Same = await r.eval(
      ATOMIC_CAS_LUA_SCRIPT,
      [testKey],
      [JSON.stringify(stateRev6), 6, 'ev-6', 120]
    );
    record(5, 'Equal revision (6 == 6) with SAME event ID accepted as idempotent update', resRev6Same === 1);

    // 6. Historical idempotent retry (Rev 4 with ev-4) against current Rev 6
    const resRev4Replay = await r.eval(
      ATOMIC_CAS_LUA_SCRIPT,
      [testKey],
      [JSON.stringify(stateRev4), 4, 'ev-4', 120]
    );
    record(6, 'Historical idempotent retry (Rev 4 vs current Rev 6) does not overwrite newer cached revision', resRev4Replay === 0);

    // Cleanup
    await r.del(testKey);

    console.log('\n================================================================');
    console.log(`REDIS CAS TEST RESULTS: ${passedCount} PASSED, ${failedCount} FAILED`);
    console.log('================================================================\n');

    if (failedCount > 0) process.exit(1);
  } catch (err) {
    console.error('Fatal Redis test error:', err);
    process.exit(1);
  }
}

main();
