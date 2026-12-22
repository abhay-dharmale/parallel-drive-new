const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const guard = require('../scripts/idor-test/guard');

const repoRoot = path.join(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8').replace(/\r\n/g, '\n');

const VALID_ENV = {
  IDOR_TARGET_ENV: 'staging',
  IDOR_STAGING_BACKEND_URL: 'http://localhost:3000',
  IDOR_STAGING_SUPABASE_URL: 'https://throwaway-staging-ref.supabase.co',
  IDOR_STAGING_SUPABASE_ANON_KEY: 'staging-anon-key-for-tests',
};

test('IDOR guard: production is refused, staging is accepted (offline)', async (t) => {
  await t.test('production backend hostnames are refused', () => {
    for (const host of [
      'parallel-drive-new.vercel.app',
      'parallel-drive-backend.onrender.com',
      'www.parallel-drive-new.vercel.app',
      'api.parallel-drive-backend.onrender.com',
      'PARALLEL-DRIVE-NEW.VERCEL.APP',
      'parallel-drive-new.vercel.app.',
    ]) {
      assert.equal(guard.isProductionHostname(host), true, host);
      const result = guard.validateTargetUrl(`https://${host}`, 'Backend');
      assert.equal(result.ok, false, host);
      assert.match(result.error, /PRODUCTION/);
    }
  });

  await t.test('preview deployments of production projects are refused', () => {
    for (const host of [
      'parallel-drive-new-git-feat-x-team.vercel.app',
      'parallel-drive-new-abc123-team.vercel.app',
      'parallel-drive-backend-pr-46.onrender.com',
    ]) {
      assert.equal(guard.isProductionHostname(host), true, host);
    }
  });

  await t.test('production project names on any domain are refused', () => {
    assert.equal(guard.isProductionHostname('parallel-drive-new.example.com'), true);
    assert.equal(guard.isProductionHostname('parallel-drive-backend.example.org'), true);
  });

  await t.test('production Supabase ref is refused on any Supabase domain', () => {
    const ref = guard.PRODUCTION_SUPABASE_REF;
    assert.equal(guard.isProductionHostname(`${ref}.supabase.co`), true);
    assert.equal(guard.isProductionHostname(`${ref}.supabase.in`), true);
    const result = guard.loadConfig({
      ...VALID_ENV,
      IDOR_STAGING_SUPABASE_URL: `https://${ref}.supabase.co`,
    });
    assert.equal(result.ok, false);
  });

  await t.test('production backend URL fails loadConfig even with staging Supabase', () => {
    const result = guard.loadConfig({
      ...VALID_ENV,
      IDOR_STAGING_BACKEND_URL: 'https://parallel-drive-new.vercel.app',
    });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => /PRODUCTION/.test(e)));
  });

  await t.test('unset required env fails closed and names every missing var', () => {
    const result = guard.loadConfig({});
    assert.equal(result.ok, false);
    for (const name of guard.REQUIRED_ENV) {
      assert.ok(
        result.errors.some((e) => e.includes(name)),
        `missing-var error names ${name}`
      );
    }
  });

  await t.test('empty-string env values fail closed', () => {
    const result = guard.loadConfig({ ...VALID_ENV, IDOR_STAGING_SUPABASE_ANON_KEY: '  ' });
    assert.equal(result.ok, false);
  });

  await t.test('IDOR_TARGET_ENV must be exactly "staging"', () => {
    for (const value of ['production', 'prod', 'Staging', 'staging '].slice(0, 3)) {
      const result = guard.loadConfig({ ...VALID_ENV, IDOR_TARGET_ENV: value });
      assert.equal(result.ok, false, value);
    }
    // Surrounding whitespace is trimmed, the value itself is exact.
    assert.equal(guard.loadConfig({ ...VALID_ENV, IDOR_TARGET_ENV: ' staging ' }).ok, true);
  });

  await t.test('valid staging config is accepted and normalised', () => {
    const result = guard.loadConfig({
      ...VALID_ENV,
      IDOR_STAGING_BACKEND_URL: 'http://localhost:3000/',
    });
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.equal(result.config.backendUrl, 'http://localhost:3000');
    assert.equal(result.config.supabaseHostname, 'throwaway-staging-ref.supabase.co');
    assert.equal(result.config.serviceRoleKey, null);
    assert.equal(result.config.guessAttempts, guard.DEFAULT_GUESS_ATTEMPTS);
  });

  await t.test('separately-named staging hosts are accepted', () => {
    const result = guard.loadConfig({
      ...VALID_ENV,
      IDOR_STAGING_BACKEND_URL: 'https://parallel-drive-staging.vercel.app',
    });
    assert.equal(result.ok, true, JSON.stringify(result.errors));
  });

  await t.test('credential-embedded, pathed, and non-http URLs are refused', () => {
    for (const url of [
      'https://user:pass@staging.example.com',
      'https://staging.example.com/api',
      'https://staging.example.com/?x=1',
      'ftp://staging.example.com',
      'not a url',
    ]) {
      const result = guard.loadConfig({ ...VALID_ENV, IDOR_STAGING_BACKEND_URL: url });
      assert.equal(result.ok, false, url);
      // The raw value (which may hold a credential) is never echoed.
      assert.ok(!result.errors.join(' ').includes('pass'), url);
    }
  });

  await t.test('identical backend and Supabase URLs are refused', () => {
    const result = guard.loadConfig({
      ...VALID_ENV,
      IDOR_STAGING_BACKEND_URL: VALID_ENV.IDOR_STAGING_SUPABASE_URL,
    });
    assert.equal(result.ok, false);
  });

  await t.test('guess attempts are bounded', () => {
    for (const value of ['0', '-1', '41', '1000', 'abc', '3.5']) {
      const result = guard.loadConfig({ ...VALID_ENV, IDOR_JOIN_GUESS_ATTEMPTS: value });
      assert.equal(result.ok, false, value);
    }
    const ok = guard.loadConfig({ ...VALID_ENV, IDOR_JOIN_GUESS_ATTEMPTS: '40' });
    assert.equal(ok.ok, true);
    assert.equal(ok.config.guessAttempts, 40);
  });

  await t.test('guess codes are deterministic, valid-format, unique, and exclude live codes', () => {
    const first = guard.deterministicGuessCodes(32, ['ABC234']);
    const second = guard.deterministicGuessCodes(32, ['ABC234']);
    assert.deepEqual(first, second);
    assert.equal(first.length, 32);
    assert.equal(new Set(first).size, 32);
    for (const code of first) {
      assert.match(code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
      assert.notEqual(code, 'ABC234');
    }
    // Excluding a code the sequence would produce removes it.
    const wouldProduce = guard.deterministicGuessCodes(5, [])[0];
    const excluded = guard.deterministicGuessCodes(5, [wouldProduce]);
    assert.ok(!excluded.includes(wouldProduce));
    // Hard cap regardless of caller input.
    assert.equal(guard.deterministicGuessCodes(10000, []).length, guard.MAX_GUESS_ATTEMPTS);
  });

  await t.test('redact masks secrets, bearer tokens, JWTs, and apikey params', () => {
    const secret = 'super-secret-staging-key';
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart123';
    const out = guard.redact(
      `key=${secret} Authorization: Bearer ${jwt} https://x.supabase.co/realtime/v1/websocket?apikey=${secret}&vsn=1.0.0`,
      [secret]
    );
    assert.ok(!out.includes(secret));
    assert.ok(!out.includes(jwt));
    assert.match(out, /\[redacted\]/);
  });

  await t.test('run.js guards before any network call and exits 2 on refusal', () => {
    const run = readSrc('scripts/idor-test/run.js');
    const guardAt = run.indexOf('guard.loadConfig(process.env)');
    assert.ok(guardAt > 0, 'run.js calls guard.loadConfig');
    for (const needle of ['client.anonSignIn', 'api(', 'client.pgSelect', 'new client.RealtimeClient']) {
      const at = run.indexOf(needle);
      assert.ok(at === -1 || at > guardAt, `${needle} only after guard`);
    }
    assert.match(run, /REFUSING TO RUN/);
    assert.match(run, /return 2;/);
  });

  await t.test('no production URL is ever a fetch target in the script', () => {
    for (const rel of ['scripts/idor-test/run.js', 'scripts/idor-test/client.js']) {
      const src = readSrc(rel);
      assert.ok(!src.includes('parallel-drive-new.vercel.app'), rel);
      assert.ok(!src.includes('parallel-drive-backend.onrender.com'), rel);
      assert.ok(!src.includes(guard.PRODUCTION_SUPABASE_REF), rel);
    }
    // The denylist itself lives only in guard.js.
    assert.ok(readSrc('scripts/idor-test/guard.js').includes('parallel-drive-new.vercel.app'));
  });

  await t.test('script carries no hardcoded credential-shaped strings', () => {
    for (const rel of [
      'scripts/idor-test/run.js',
      'scripts/idor-test/client.js',
      'scripts/idor-test/guard.js',
    ]) {
      const src = readSrc(rel);
      assert.ok(!/eyJ[A-Za-z0-9_-]{20,}\./.test(src), `${rel}: no JWT literal`);
      assert.ok(!/sb_(secret|publishable)_[A-Za-z0-9_-]{10,}/.test(src), `${rel}: no Supabase key literal`);
    }
  });
});
