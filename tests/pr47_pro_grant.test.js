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

const pe = loadTsModule('backend/src/lib/proEntitlement.ts');
const vt = loadTsModule('frontend/src/utils/vibeThrottle.ts');
const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

// ── R3-1: row evaluation ──────────────────────────────────────────

test('rowIsPro requires is_pro and a real future expiry', () => {
  assert.equal(pe.rowIsPro({ is_pro: true, expires_at_ms: NOW + DAY }, NOW), true);
  assert.equal(pe.rowIsPro({ is_pro: true, expires_at_ms: null }, NOW), false);
  assert.equal(pe.rowIsPro({ is_pro: true, expires_at_ms: NOW - 1 }, NOW), false);
  assert.equal(pe.rowIsPro({ is_pro: false, expires_at_ms: NOW + DAY }, NOW), false);
  assert.equal(pe.rowIsPro(null, NOW), false);
  assert.equal(pe.rowIsPro(undefined, NOW), false);
});

test('partner grant expiry capped at 48h, never from a claim', () => {
  assert.equal(
    pe.partnerGrantExpiresAtMs({ is_pro: true, expires_at_ms: NOW + 30 * DAY }, NOW),
    NOW + 48 * HOUR
  );
  assert.equal(
    pe.partnerGrantExpiresAtMs({ is_pro: true, expires_at_ms: NOW + 2 * HOUR }, NOW),
    NOW + 2 * HOUR
  );
  assert.equal(pe.partnerGrantExpiresAtMs({ is_pro: true, expires_at_ms: null }, NOW), null);
});

test('pro gate enforced only when payments live', () => {
  assert.equal(pe.proGateEnforced({}), false);
  assert.equal(pe.proGateEnforced({ REVENUECAT_WEBHOOK_SECRET: 'x' }), true);
  assert.equal(pe.proGateEnforced({ PRO_GATE_ENFORCED: 'true' }), true);
  assert.equal(pe.proGateEnforced({ PRO_GATE_ENFORCED: 'false' }), false);
});

// ── R3-2: webhook mapping ─────────────────────────────────────────

test('future-dated event timestamp clamped to now+5min', () => {
  const mapped = pe.mapEntitlementEvent(
    'RENEWAL', NOW + 30 * DAY, NOW + 365 * DAY, NOW
  );
  assert.equal(mapped.eventAtMs, NOW + 5 * 60 * 1000);
  assert.equal(mapped.isPro, true);
});

test('null expiry never grants, including neutral events', () => {
  for (const type of ['INITIAL_PURCHASE', 'CANCELLATION', 'BILLING_ISSUE', 'UNCANCELLATION']) {
    const mapped = pe.mapEntitlementEvent(type, null, NOW, NOW);
    assert.equal(mapped.isPro, false, type);
    assert.equal(mapped.expiresAtMs, null, type);
  }
});

test('revoking events never grant even with future expiry', () => {
  for (const type of ['EXPIRATION', 'REFUND']) {
    assert.equal(pe.mapEntitlementEvent(type, NOW + DAY, NOW, NOW).isPro, false);
  }
});

test('absurd expiry ignored; unknown/TRANSFER not mapped here', () => {
  assert.equal(pe.mapEntitlementEvent('RENEWAL', NOW + 3 * 366 * DAY, NOW, NOW), null);
  assert.equal(pe.mapEntitlementEvent('TEST', NOW + DAY, NOW, NOW), null);
  assert.equal(pe.mapEntitlementEvent('TRANSFER', NOW + DAY, NOW, NOW), null);
  assert.equal(pe.isKnownEntitlementEvent('TRANSFER'), true);
  assert.equal(pe.isKnownEntitlementEvent('TEST'), false);
});

test('transfer user ids: UUID-only, deduped, lowercased', () => {
  const a = 'AAAAAAAA-1111-2222-3333-444444444444';
  assert.deepEqual(pe.transferUserIds([a, a.toLowerCase(), 'nope', 42, null]), [
    a.toLowerCase(),
  ]);
  assert.deepEqual(pe.transferUserIds(null), []);
  assert.deepEqual(pe.transferUserIds('x'), []);
});

// ── R3-6: vibe throttle ───────────────────────────────────────────

test('vibe throttle: burst 3 then 1 per 2s', () => {
  const t = vt.createVibeThrottle();
  assert.equal(t.allow(NOW), true);
  assert.equal(t.allow(NOW), true);
  assert.equal(t.allow(NOW), true);
  assert.equal(t.allow(NOW), false);
  assert.equal(t.allow(NOW + 1999), false);
  assert.equal(t.allow(NOW + 2000), true);
  assert.equal(t.allow(NOW + 2000), false);
  // Long pause refills to burst, not beyond.
  assert.equal(t.allow(NOW + 60_000), true);
  assert.equal(t.allow(NOW + 60_000), true);
  assert.equal(t.allow(NOW + 60_000), true);
  assert.equal(t.allow(NOW + 60_000), false);
});

// ── Wiring contracts ──────────────────────────────────────────────

test('broadcast is a hint only; backend endpoint is authority', () => {
  const app = readSrc('frontend/src/context/AppContext.tsx');
  assert.ok(app.includes('partnerProGrantHint(activeSessionIdRef.current)'));
  assert.ok(!app.includes('setPartnerProGrant(payload.expiresAtMs)'));
  const purchase = readSrc('frontend/src/services/purchaseService.ts');
  assert.ok(purchase.includes('/pro-grant'));
  assert.ok(!purchase.includes('export function setPartnerProGrant'));
  const sessions = readSrc('backend/src/routes/sessions.ts');
  assert.ok(sessions.includes("'/:id/pro-grant'"));
  assert.ok(sessions.includes('Not a participant of this session'));
});

test('music gate: youtube only, audius/play free', () => {
  const music = readSrc('backend/src/routes/youtubeMusic.ts');
  assert.ok(music.includes('youtubeProGate'));
  assert.ok(music.includes("req.query.source !== 'youtube'"));
  assert.ok(music.includes('PRO_REQUIRED'));
  // /play (Audius resolution) carries no pro gate.
  const playBlock = music.slice(music.indexOf("'/play/:trackId'"));
  assert.ok(!playBlock.includes('youtubeProGate'));
});

test('ended session answers status only (R3-5)', () => {
  const sessions = readSrc('backend/src/routes/sessions.ts');
  const start = sessions.indexOf("if (session.status === 'ended')");
  const endedBlock = sessions.slice(start, sessions.indexOf('return;', start));
  assert.ok(endedBlock.includes('terminationReason'));
  assert.ok(!endedBlock.includes('destinationName'));
  assert.ok(!endedBlock.includes('code: session.code'));
});

test('webhook: transfer handled, clamp + null-expiry via lib', () => {
  const hook = readSrc('backend/src/routes/revenuecatWebhook.ts');
  assert.ok(hook.includes("type === 'TRANSFER'"));
  assert.ok(hook.includes('transferred_from'));
  assert.ok(hook.includes('mapEntitlementEvent'));
  assert.ok(!hook.includes('expiresAtMs === null ||'));
  const migration = readSrc(
    'supabase/migrations/20261222_pro_entitlement_hardening.sql'
  );
  assert.ok(migration.includes('is distinct from'));
});

test('vibe receive throttled on both paths', () => {
  const app = readSrc('frontend/src/context/AppContext.tsx');
  // Phase 2: vibeAllowed = per-sender bucket + global bucket, so one
  // member cannot starve the group and the group cannot flood.
  const hits = app.match(/vibeAllowed\(/g) || [];
  assert.equal(hits.length, 2);
  assert.ok(app.includes('vibeThrottleBySenderRef'));
  assert.ok(app.includes('vibeThrottleRef.current.allow'));
});
