const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

// Test-phase Pro unlock (EXPO_PUBLIC_PRO_TEST_UNLOCK): lets Abhay test
// Pro features before Play Store products exist in RevenueCat. The
// bypass must be physically unable to ship — app.config.js refuses
// the production profile with the flag set.

test('production profile refuses to build with the test unlock set', () => {
  const { execFileSync } = require('node:child_process');
  const cfgPath = path.join(__dirname, '..', 'frontend', 'app.config.js');
  const run = (env) => {
    try {
      execFileSync(process.execPath, ['-e', `require(${JSON.stringify(cfgPath)})`], {
        env: { ...process.env, ...env },
        stdio: 'pipe',
      });
      return true;
    } catch {
      return false;
    }
  };
  const prodAndroid = {
    EAS_BUILD_PROFILE: 'production',
    EAS_BUILD_PLATFORM: 'android',
    EXPO_PUBLIC_REVENUECAT_GOOGLE_KEY: 'goog_real',
    EXPO_PUBLIC_REVENUECAT_APPLE_KEY: '',
  };
  // Production + flag: refused, even with a valid RevenueCat key.
  assert.equal(run({ ...prodAndroid, EXPO_PUBLIC_PRO_TEST_UNLOCK: 'true' }), false);
  // Production without the flag: builds as before.
  assert.equal(run({ ...prodAndroid, EXPO_PUBLIC_PRO_TEST_UNLOCK: '' }), true);
  assert.equal(run({ ...prodAndroid, EXPO_PUBLIC_PRO_TEST_UNLOCK: 'false' }), true);
  // Preview/development/local with the flag: allowed for testing.
  assert.equal(run({ EAS_BUILD_PROFILE: 'preview', EAS_BUILD_PLATFORM: 'android', EXPO_PUBLIC_PRO_TEST_UNLOCK: 'true' }), true);
  assert.equal(run({ EAS_BUILD_PROFILE: '', EAS_BUILD_PLATFORM: '', EXPO_PUBLIC_PRO_TEST_UNLOCK: 'true' }), true);
});

test('purchaseService short-circuits entitlement only on exact true, without caching', () => {
  const src = read('frontend/src/services/purchaseService.ts');
  assert.ok(
    src.includes("process.env.EXPO_PUBLIC_PRO_TEST_UNLOCK === 'true'"),
    'flag must require the exact string true (default/absent = off)'
  );
  const isPro = src.slice(src.indexOf('export async function isProUser'));
  const unlockAt = isPro.indexOf('if (PRO_TEST_UNLOCK) return true;');
  // PR #43: isProUser delegates to getProEntitlement (which holds the
  // RevenueCat check); the unlock must short-circuit before that too.
  const rcAt = isPro.indexOf('getProEntitlement()');
  assert.ok(unlockAt !== -1 && rcAt !== -1 && unlockAt < rcAt,
    'unlock must short-circuit before the RevenueCat check so all callers inherit it');
  // The unlock path must not persist Pro=true to the keychain cache,
  // or a later flag-less build could inherit it.
  const unlockBlock = isPro.slice(0, rcAt);
  assert.ok(!unlockBlock.includes('setCachedProStatus'),
    'test unlock must not write the cached Pro status');
});

test('.env.example documents the flag as testing-only', () => {
  const env = read('frontend/.env.example');
  assert.ok(env.includes('EXPO_PUBLIC_PRO_TEST_UNLOCK'));
  assert.ok(/TESTING ONLY/.test(env));
  assert.ok(!/^EXPO_PUBLIC_PRO_TEST_UNLOCK=true$/m.test(env),
    'example must not enable the flag by default');
});
