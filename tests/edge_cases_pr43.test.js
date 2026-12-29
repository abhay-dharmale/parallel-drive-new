const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

test('PR #43 webhook: accepts raw or Bearer secret in constant time and normalizes UUID case', () => {
  const hook = readSrc('backend/src/routes/revenuecatWebhook.ts');
  assert.match(hook, /Bearer \$\{secret\}/);
  assert.match(hook, /timingSafeEqual/);
  assert.match(hook, /appUserId\.trim\(\)\.toLowerCase\(\)/);
});

test('PR #43 AppContext: partner_joined forces Pro grant and mid-drive purchases broadcast immediately', () => {
  const ctx = readSrc('frontend/src/context/AppContext.tsx');
  assert.match(ctx, /announceProStatus\(channel,\s*\{\s*force:\s*true\s*\}\)/);
  assert.match(ctx, /if \(!state\.session\)\s*\{\s*lastProAnnounceRef\.current\s*=\s*0;\s*clearPartnerProGrant\(\);/s);
  assert.match(ctx, /subscribeProChanges\(sendOwnPro\)/);
});

test('PR #43 purchaseService: identifyPurchasesUser caches logIn customerInfo and binds dev/demo userId', () => {
  const svc = readSrc('frontend/src/services/purchaseService.ts');
  assert.match(svc, /const\s*\{\s*customerInfo\s*\}\s*=\s*await Purchases\.logIn\(userId\)/);
  assert.match(svc, /cacheEntitlement\(entitlementFromCustomerInfo\(customerInfo\)\)/);
  assert.match(svc, /userId:\s*identifiedUserId/);
  assert.match(svc, /entitlementInFlight\s*=\s*null/);
});

test('PR #43 ProPaywallModal and screens: dark-mode contrast, timer cleanup, unmount guards', () => {
  const paywall = readSrc('frontend/src/components/ProPaywallModal.tsx');
  assert.match(paywall, /isDark\s*\?\s*colors\.mint\s*:\s*colors\.moss/);
  assert.match(paywall, /closeTimerRef/);
  // 2026-12-29: choose-date stepper removed — plans are direct.
  assert.ok(!paywall.includes('Going on a trip?'));
  assert.match(paywall, /if \(!visible\)/);

  for (const rel of [
    'frontend/src/components/MusicTab.tsx',
  ]) {
    const src = readSrc(rel);
    assert.match(src, /let active = true;/);
    assert.match(src, /hasProAccess\(\)\.then\(\(ok\) => \{\s*if \(active\) setIsPro\(ok\);\s*\}\)/);
  }
});
