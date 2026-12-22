'use strict';

/**
 * guard.js — fail-closed target validation for the IDOR/BOLA test script.
 *
 * This module is pure (no network, no fs) so it can be unit-tested
 * offline in tests/idor_guard.test.js. run.js MUST call loadConfig()
 * and refuse to make any request unless it returns ok:true.
 *
 * Safety model (defence in depth, all must pass):
 *   1. Required env vars are present (staging URLs + anon key).
 *   2. IDOR_TARGET_ENV is exactly "staging" — an explicit operator
 *      assertion that the targets are a throwaway staging stack.
 *   3. Neither target hostname matches production: the production
 *      Vercel/Render hostnames, any subdomain of them, Vercel/Render
 *      preview-deployment hostnames of the production projects, any
 *      host whose first label is the production project name, or the
 *      production Supabase project ref.
 *   4. URLs are plain http(s) origins: no embedded credentials, no
 *      query/fragment, no path prefix. This prevents credential
 *      leakage into logs and "looks like staging, routes to prod"
 *      path tricks.
 *
 * Error messages never echo env values (a mistyped URL may contain a
 * credential). The one exception is a matched production hostname,
 * which is public information and the most useful thing to show.
 */

// Production backend hostnames (Vercel + Render). Public DNS names,
// also named in the repo's release reports.
const PRODUCTION_HOSTS = [
  'parallel-drive-new.vercel.app',
  'parallel-drive-backend.onrender.com',
];

// Production Supabase project ref, as recorded in the repo's release
// reports (RELEASE_CANDIDATE_2_REPORT.md). A project ref is part of
// the public project URL, not a secret; embedding it here is what lets
// the guard refuse the production database by name.
const PRODUCTION_SUPABASE_REF = 'igrcvzqazmxmdgabgirz';

// First DNS label of either production project. A staging stack must
// not reuse these names on ANY domain (custom domains included):
// name the staging projects something else, or use localhost.
const PRODUCTION_FIRST_LABELS = ['parallel-drive-new', 'parallel-drive-backend'];

// Preview deployments of the production projects share the production
// environment variables unless proven otherwise, so they are treated
// as production: <project>-<anything>.vercel.app / .onrender.com.
const PRODUCTION_HOST_PATTERNS = [
  /^parallel-drive-new(-[a-z0-9-]+)?\.vercel\.app$/,
  /^parallel-drive-backend(-[a-z0-9-]+)?\.onrender\.com$/,
];

const REQUIRED_ENV = [
  'IDOR_TARGET_ENV',
  'IDOR_STAGING_BACKEND_URL',
  'IDOR_STAGING_SUPABASE_URL',
  'IDOR_STAGING_SUPABASE_ANON_KEY',
];

const DEFAULT_GUESS_ATTEMPTS = 32;
const MAX_GUESS_ATTEMPTS = 40;

function normalizeHostname(hostname) {
  return String(hostname || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '') // IPv6 brackets
    .replace(/\.$/, ''); // trailing root dot
}

/** True if the hostname is, or could route to, production. */
function isProductionHostname(rawHostname) {
  const host = normalizeHostname(rawHostname);
  if (!host) return false;

  for (const prod of PRODUCTION_HOSTS) {
    if (host === prod || host.endsWith('.' + prod)) return true;
  }
  for (const pattern of PRODUCTION_HOST_PATTERNS) {
    if (pattern.test(host)) return true;
  }
  const labels = host.split('.');
  if (PRODUCTION_FIRST_LABELS.includes(labels[0])) return true;
  // Production Supabase project, on any Supabase domain variant.
  if (labels.includes(PRODUCTION_SUPABASE_REF)) return true;
  return false;
}

/**
 * Validate one target URL. Returns { ok:true, origin, hostname } or
 * { ok:false, error }. `label` is a human name ("backend"/"Supabase")
 * used in messages; the raw value is never echoed back.
 */
function validateTargetUrl(raw, label) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, error: `${label} URL is unset or empty.` };
  }
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, error: `${label} URL is not a valid URL.` };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: `${label} URL must use http or https.` };
  }
  if (url.username || url.password) {
    return {
      ok: false,
      error: `${label} URL must not embed credentials in the URL authority.`,
    };
  }
  if (url.search || url.hash) {
    return {
      ok: false,
      error: `${label} URL must not contain a query string or fragment.`,
    };
  }
  if (url.pathname !== '/' && url.pathname !== '') {
    return {
      ok: false,
      error: `${label} URL must be a bare origin with no path prefix.`,
    };
  }
  const hostname = normalizeHostname(url.hostname);
  if (isProductionHostname(hostname)) {
    return {
      ok: false,
      error:
        `${label} URL hostname "${hostname}" is PRODUCTION (or a preview ` +
        'deployment of a production project). Refusing to run. Point the ' +
        'script at a throwaway staging stack — see scripts/idor-test/README.md.',
    };
  }
  return { ok: true, origin: url.origin, hostname };
}

/**
 * Load and validate configuration from an env-like object.
 * Returns { ok:true, config } or { ok:false, errors:[...] } with
 * every problem listed (names only, never values).
 */
function loadConfig(env) {
  const errors = [];
  const source = env || {};

  for (const name of REQUIRED_ENV) {
    if (typeof source[name] !== 'string' || source[name].trim() === '') {
      errors.push(`Required env var ${name} is unset or empty.`);
    }
  }

  if (
    typeof source.IDOR_TARGET_ENV === 'string' &&
    source.IDOR_TARGET_ENV.trim() !== '' &&
    source.IDOR_TARGET_ENV.trim() !== 'staging'
  ) {
    errors.push(
      'IDOR_TARGET_ENV must be exactly "staging". This script only ever ' +
        'runs against a throwaway staging stack, never production.'
    );
  }

  let backend = null;
  let supabase = null;
  if (source.IDOR_STAGING_BACKEND_URL) {
    backend = validateTargetUrl(source.IDOR_STAGING_BACKEND_URL, 'Backend');
    if (!backend.ok) errors.push(backend.error);
  }
  if (source.IDOR_STAGING_SUPABASE_URL) {
    supabase = validateTargetUrl(source.IDOR_STAGING_SUPABASE_URL, 'Supabase');
    if (!supabase.ok) errors.push(supabase.error);
  }
  if (backend && backend.ok && supabase && supabase.ok) {
    if (backend.origin === supabase.origin) {
      errors.push(
        'Backend and Supabase URLs are identical; they must be two ' +
          'different staging services.'
      );
    }
  }

  let guessAttempts = DEFAULT_GUESS_ATTEMPTS;
  const rawGuesses = source.IDOR_JOIN_GUESS_ATTEMPTS;
  if (rawGuesses !== undefined && String(rawGuesses).trim() !== '') {
    const parsed = Number(rawGuesses);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_GUESS_ATTEMPTS) {
      errors.push(
        `IDOR_JOIN_GUESS_ATTEMPTS must be an integer between 1 and ` +
          `${MAX_GUESS_ATTEMPTS} (bounded on purpose; default ${DEFAULT_GUESS_ATTEMPTS}).`
      );
    } else {
      guessAttempts = parsed;
    }
  }

  if (errors.length > 0) return { ok: false, errors };

  const serviceRoleKey =
    typeof source.IDOR_STAGING_SUPABASE_SERVICE_ROLE_KEY === 'string' &&
    source.IDOR_STAGING_SUPABASE_SERVICE_ROLE_KEY.trim() !== ''
      ? source.IDOR_STAGING_SUPABASE_SERVICE_ROLE_KEY.trim()
      : null;

  return {
    ok: true,
    config: {
      backendUrl: backend.origin,
      backendHostname: backend.hostname,
      supabaseUrl: supabase.origin,
      supabaseHostname: supabase.hostname,
      anonKey: source.IDOR_STAGING_SUPABASE_ANON_KEY.trim(),
      serviceRoleKey,
      guessAttempts,
    },
  };
}

/**
 * Redact secrets from any text destined for stdout/stderr: exact
 * secret values supplied by the caller, Bearer tokens, JWT-shaped
 * strings, and apikey query parameters.
 */
function redact(text, secrets) {
  let out = String(text == null ? '' : text);
  for (const secret of secrets || []) {
    if (typeof secret === 'string' && secret.length >= 4) {
      out = out.split(secret).join('[redacted]');
    }
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]');
  out = out.replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[redacted-jwt]');
  out = out.replace(/([?&]apikey=)[^&\s"']+/gi, '$1[redacted]');
  return out;
}

// Same charset the backend draws session codes from
// (backend/src/routes/sessions.ts generateCode).
const CODE_CHARSET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/**
 * Deterministic wrong-code list for the bounded join-guessing check.
 * Same list every run; excludes any live codes the caller passes in
 * (the run's own session codes) so a "guess" can never accidentally
 * join a test session. Count is hard-capped.
 */
function deterministicGuessCodes(count, exclude) {
  const excluded = new Set(
    (exclude || []).map((c) => String(c).trim().toUpperCase())
  );
  const wanted = Math.max(0, Math.min(Math.floor(count) || 0, MAX_GUESS_ATTEMPTS));
  const codes = [];
  // Fixed-seed xorshift32: identical sequence on every machine/run.
  // (An LCG's low bits cycle too short for % charset extraction.)
  let state = 0x2f6e2b1;
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state;
  };
  let guard = 0;
  while (codes.length < wanted && guard < wanted * 50 + 100) {
    guard += 1;
    let code = '';
    for (let i = 0; i < 6; i += 1) {
      code += CODE_CHARSET[next() % CODE_CHARSET.length];
    }
    if (excluded.has(code) || codes.includes(code)) continue;
    codes.push(code);
  }
  return codes;
}

module.exports = {
  PRODUCTION_HOSTS,
  PRODUCTION_SUPABASE_REF,
  REQUIRED_ENV,
  DEFAULT_GUESS_ATTEMPTS,
  MAX_GUESS_ATTEMPTS,
  normalizeHostname,
  isProductionHostname,
  validateTargetUrl,
  loadConfig,
  redact,
  deterministicGuessCodes,
};
