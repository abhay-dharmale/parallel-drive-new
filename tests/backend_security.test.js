const test = require('node:test');
const assert = require('node:assert/strict');

test('Backend Security, CORS & Invitation Link Contracts', async (t) => {
  await t.test('1. CORS: Missing or empty ALLOWED_ORIGINS fails closed for browser origins', () => {
    const isDev = false;
    const allowedOrigins = ''.split(',').map((o) => o.trim()).filter(Boolean);

    function checkCors(origin) {
      if (!origin) return true; // Native mobile apps without origin
      if (allowedOrigins.length > 0 && allowedOrigins.includes(origin)) return true;
      if (isDev && (origin.startsWith('http://localhost') || origin.startsWith('exp://'))) return true;
      return false; // Fail closed
    }

    assert.equal(checkCors(undefined), true, 'Native mobile app request (no origin) allowed');
    assert.equal(checkCors('https://malicious-website.com'), false, 'Browser origin blocked when allowlist is empty');
    assert.equal(checkCors('http://localhost:3000'), false, 'Localhost origin blocked in production');
  });

  await t.test('2. CORS: Explicit configured allowlist permits only allowed origin', () => {
    const isDev = false;
    const allowedOrigins = ['https://paralleldrive.app', 'https://parallel-drive-new.vercel.app'];

    function checkCors(origin) {
      if (!origin) return true;
      if (allowedOrigins.length > 0 && allowedOrigins.includes(origin)) return true;
      return false;
    }

    assert.equal(checkCors('https://paralleldrive.app'), true, 'Allowed domain accepted');
    assert.equal(checkCors('https://parallel-drive-new.vercel.app'), true, 'Allowed vercel domain accepted');
    assert.equal(checkCors('https://evil.com'), false, 'Unapproved domain rejected');
  });

  await t.test('3. Invitation validation: Strictly 6 uppercase alphanumeric characters', () => {
    function validateInviteCode(rawCode) {
      const trimmed = (rawCode || '').trim().toUpperCase();
      const isValid = /^[A-Z0-9]{6}$/.test(trimmed);
      return {
        isValid,
        code: isValid ? trimmed : null,
      };
    }

    // Valid inputs
    assert.deepEqual(validateInviteCode('KE8VFN'), { isValid: true, code: 'KE8VFN' });
    assert.deepEqual(validateInviteCode('ke8vfn'), { isValid: true, code: 'KE8VFN' }, 'Lower-case normalized to upper');
    assert.deepEqual(validateInviteCode('  N85Z5B  '), { isValid: true, code: 'N85Z5B' }, 'Whitespace trimmed');

    // Invalid / Malformed inputs — MUST NOT silently truncate!
    assert.equal(validateInviteCode('KE8V').isValid, false, 'Incomplete code rejected');
    assert.equal(validateInviteCode('KE8VFN123').isValid, false, 'Overlong code rejected without truncation');
    assert.equal(validateInviteCode('KE8-VFN').isValid, false, 'Code with separator rejected without truncation');
    assert.equal(validateInviteCode('KE8@FN').isValid, false, 'Invalid characters rejected');
    assert.equal(validateInviteCode('').isValid, false, 'Empty code rejected');
  });

  await t.test('4. Apple Universal Links: Fails closed (503) when APPLE_TEAM_ID is missing', () => {
    function getAppleSiteAssociation(teamId) {
      if (!teamId) {
        return { status: 503, error: 'Apple Team ID not configured' };
      }
      return {
        status: 200,
        applinks: {
          details: [{ appID: `${teamId}.com.abhaydharmale.paralleldrive` }],
        },
      };
    }

    const unconfigured = getAppleSiteAssociation(undefined);
    assert.equal(unconfigured.status, 503);
    assert.equal(unconfigured.error, 'Apple Team ID not configured');

    const configured = getAppleSiteAssociation('ABCDE12345');
    assert.equal(configured.status, 200);
    assert.equal(configured.applinks.details[0].appID, 'ABCDE12345.com.abhaydharmale.paralleldrive');
  });
});
