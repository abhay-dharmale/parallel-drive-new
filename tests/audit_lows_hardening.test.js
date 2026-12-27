const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8').replace(/\r\n/g, '\n');

test('refusal logs mask session codes like success logs', () => {
  const s = read('backend/src/routes/sessions.ts');
  // Join refusals now come from the atomic RPC as one masked log
  // line (code is normalised before the RPC call); no log line may
  // carry the full bearer code.
  assert.ok(!s.includes('REFUSED code=${code}'));
  assert.ok(!s.includes('REFUSED code=${code.trim()'));
  assert.equal((s.match(/REFUSED code=\$\{code\.slice\(0, 2\)\}••/g) || []).length, 1);
  assert.ok(s.includes('(code ${code.slice(0, 2)}••,'), 'join success log masked');
});

test('geocoding rounds GPS bias to 2 decimals for Photon and Nominatim', () => {
  const g = read('frontend/src/services/geocodingService.ts');
  assert.ok(g.includes('Math.round(bias.latitude * 100) / 100'));
  assert.ok(!g.includes('&lat=${bias.latitude}'));
  assert.ok(!g.includes('viewbox=${bias.longitude - 1.5}'));
});

test('IP pre-limiter runs before auth on all /api routes; creation IP-limited', () => {
  const app = read('backend/src/app.ts');
  assert.ok(app.indexOf("app.use('/api', authPreLimiter)") < app.indexOf("app.use('/api/sessions'"));
  const rl = read('backend/src/middleware/rateLimit.ts');
  assert.ok(rl.includes('export const authPreLimiter'));
  assert.ok(rl.includes('export const createLimiter'));
  const s = read('backend/src/routes/sessions.ts');
  assert.ok(s.includes("'/create',\n  requireAuth,\n  createLimiter,"));
});

test('waiting sessions capped per creator', () => {
  const s = read('backend/src/routes/sessions.ts');
  assert.ok(s.includes('TOO_MANY_WAITING_SESSIONS'));
  assert.ok(s.includes('(waitingCount ?? 0) >= 3'));
});

test('music browsing is authenticated + layered-limited, not paired-gated; forceRefresh is quota-capped', () => {
  // PR #35: the active-paired gate made trending/search fail for
  // every solo/waiting session. Browsing now requires auth plus
  // per-user/per-IP limiters; quota is bounded in the services.
  const m = read('backend/src/routes/youtubeMusic.ts');
  assert.ok(!m.includes('requireLiveDrive'), 'paired gate removed from browsing');
  assert.equal((m.match(/requireAuth,/g) || []).length, 3, 'all music routes authenticated');
  assert.ok(m.includes('trendingIpLimiter') && m.includes('youtubeSearchIpLimiter'));
  assert.ok(m.includes('forceRefreshAllowed(req.userId'));
});

test('RevenueCat demo keys fail closed outside __DEV__', () => {
  const p = read('frontend/src/services/purchaseService.ts');
  // PR #43 shape: demo/missing keys fail closed in production
  // entitlement checks, and purchase with no live offering is an
  // honest unavailable — never a fake unlock in any build type.
  assert.ok(p.includes('if (!hasRealKey() && !__DEV__)'));
  assert.ok(!p.includes('default unlocked in demo-key builds'));
  assert.ok(p.includes('Pro plans are not available yet'));
  const cfg = read('frontend/app.config.js');
  assert.ok(cfg.includes("EAS_BUILD_PROFILE === 'production'"));
  assert.ok(cfg.includes('EXPO_PUBLIC_REVENUECAT_GOOGLE_KEY'));
  assert.ok(cfg.includes('EAS_BUILD_PLATFORM'));
});

test('production RevenueCat guard is per-platform, unknown platform fails closed', () => {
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
  const prod = { EAS_BUILD_PROFILE: 'production' };
  const noKeys = {
    EXPO_PUBLIC_REVENUECAT_APPLE_KEY: '',
    EXPO_PUBLIC_REVENUECAT_GOOGLE_KEY: '',
  };
  // Android-only production build needs only the Google key.
  assert.equal(run({ ...prod, ...noKeys, EAS_BUILD_PLATFORM: 'android', EXPO_PUBLIC_REVENUECAT_GOOGLE_KEY: 'goog_real' }), true);
  assert.equal(run({ ...prod, ...noKeys, EAS_BUILD_PLATFORM: 'android' }), false);
  assert.equal(run({ ...prod, ...noKeys, EAS_BUILD_PLATFORM: 'android', EXPO_PUBLIC_REVENUECAT_GOOGLE_KEY: 'goog_demo_key' }), false);
  // iOS production build needs only the Apple key.
  assert.equal(run({ ...prod, ...noKeys, EAS_BUILD_PLATFORM: 'ios', EXPO_PUBLIC_REVENUECAT_APPLE_KEY: 'appl_real' }), true);
  assert.equal(run({ ...prod, ...noKeys, EAS_BUILD_PLATFORM: 'ios', EXPO_PUBLIC_REVENUECAT_GOOGLE_KEY: 'goog_real' }), false);
  // Unknown platform in production requires both (fail closed).
  assert.equal(run({ ...prod, ...noKeys, EAS_BUILD_PLATFORM: '', EXPO_PUBLIC_REVENUECAT_GOOGLE_KEY: 'goog_real' }), false);
  assert.equal(run({ ...prod, ...noKeys, EAS_BUILD_PLATFORM: '', EXPO_PUBLIC_REVENUECAT_GOOGLE_KEY: 'goog_real', EXPO_PUBLIC_REVENUECAT_APPLE_KEY: 'appl_real' }), true);
  // Non-production config evaluation unaffected.
  assert.equal(run({ EAS_BUILD_PROFILE: '', ...noKeys, EAS_BUILD_PLATFORM: '' }), true);
});

test('android unused permissions blocked/removed; AsyncStorage excluded from backup', () => {
  const cfg = read('frontend/app.config.js');
  for (const perm of ['RECORD_AUDIO', 'SYSTEM_ALERT_WINDOW', 'READ_EXTERNAL_STORAGE', 'WRITE_EXTERNAL_STORAGE']) {
    assert.ok(cfg.includes(`blockedPermissions`) && cfg.includes(perm), perm);
  }
  const manifest = read('frontend/android/app/src/main/AndroidManifest.xml');
  assert.ok(manifest.includes('RECORD_AUDIO" tools:node="remove"'));
  assert.ok(manifest.includes('android:fullBackupContent="@xml/backup_rules"'));
  assert.ok(manifest.includes('android:dataExtractionRules="@xml/data_extraction_rules"'));
  assert.ok(read('frontend/android/app/src/main/res/xml/backup_rules.xml').includes('RKStorage'));
  assert.ok(read('frontend/android/app/src/main/res/xml/data_extraction_rules.xml').includes('RKStorage'));
});

test('pg_cron cleanup migration schedules existing cleanup function idempotently', () => {
  const sql = read('supabase/migrations/20261212_cleanup_cron.sql');
  assert.ok(sql.includes('create extension if not exists pg_cron'));
  assert.ok(sql.includes("cron.unschedule('parallel-drive-cleanup')"));
  assert.ok(sql.includes('cleanup_expired_sessions()'));
});

test('backend test scripts excluded from production dist build', () => {
  assert.ok(read('backend/tsconfig.json').includes('"src/scripts"'));
});
