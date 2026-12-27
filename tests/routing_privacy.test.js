const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('partner coordinate rounding is 3 decimals (~110m grid)', () => {
  const r = read('frontend/src/services/routingService.ts');
  assert.ok(r.includes('Math.round(coord.latitude * 1000) / 1000'));
  assert.ok(r.includes('Math.round(coord.longitude * 1000) / 1000'));
});

test('partner origin/via/destination all rounded before sending; own stays exact', () => {
  const r = read('frontend/src/services/routingService.ts');
  assert.ok(r.includes("partnerPoint === 'origin' ? roundPartnerCoordinate(origin) : origin"));
  assert.ok(r.includes("partnerPoint === 'destination' || partnerPoint === 'origin'"));
  assert.ok(r.includes("partnerPoint === 'via' ? roundPartnerCoordinate(rawVia) : rawVia"));
  // Payloads built from effective (rounded) coordinates only.
  assert.ok(r.includes('{ lat: effectiveOrigin.latitude, lon: effectiveOrigin.longitude }'));
  assert.ok(r.includes('${effectiveOrigin.longitude},${effectiveOrigin.latitude};${via.longitude}'));
  assert.ok(!r.includes('${origin.longitude},${origin.latitude};${via.longitude}'));
});

test('partner-involving requests are single-provider with fallback only', () => {
  const r = read('frontend/src/services/routingService.ts');
  assert.ok(r.includes('osrmRoutes = valhallaPrimary?.trip ? [] : await fetchOsrm();'));
  assert.ok(r.includes('!partnerPoint && spanMeters > 2500'));
  // Parallel race retained only in the own-route branch.
  const partnerBranch = r.slice(r.indexOf('if (partnerPoint) {'), r.indexOf('} else {', r.indexOf('if (partnerPoint) {')));
  assert.ok(!partnerBranch.includes('Promise.all'));
});

test('call sites mark partner points; partner route is tap-gated, meet throttle widened', () => {
  // PR #33: call sites live in the shared usePartnerRoute hook.
  const s = read('frontend/src/hooks/usePartnerRoute.ts');
  assert.ok(s.includes("purpose: 'partner'"));
  assert.ok(s.includes("partnerPoint: 'origin'"));
  assert.ok(s.includes("partnerPoint: 'via' as const"));
  assert.ok(s.includes("partnerPoint: 'destination' as const"));
  assert.ok(s.includes("mode === 'theirs' && !dest"));
  const util = read('frontend/src/utils/partnerRoute.ts');
  assert.ok(util.includes('PARTNER_ROUTE_THROTTLE_MS = 15_000'));
});

test('disclosure is honest about routing servers and re-acknowledged (v3 group)', () => {
  const m = read('frontend/src/components/PrivacyDisclosureModal.tsx');
  assert.ok(!m.includes('never made public or accessible to third parties'));
  assert.ok(m.includes('public routing servers (OSRM and Valhalla'));
  assert.ok(m.includes('your exact location is sent'));
  assert.ok(m.includes('approximate position (rounded to about a 100-metre grid'));
  // v3: group drives — exact live location shared with the group.
  assert.ok(m.includes("PRIVACY_TERMS_VERSION = 'v3'"));
  assert.ok(m.includes('Everyone in your drive can see your exact live location'));
  assert.ok(!m.includes('never shown to your partner'));
});
