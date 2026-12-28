#!/usr/bin/env node
// Release gate for local Gradle release builds (T-196, T-197). EAS
// production builds are checked in app.config.js. Run by
// android/app/build.gradle; also `node scripts/release-gate.js`.
// Prints names of settings only, never their values.
const fs = require('node:fs');
const path = require('node:path');

/** Same files and order as Expo in production: the first match wins. */
function releaseEnv(root, processEnv) {
  const env = { ...processEnv };
  for (const name of ['.env.production.local', '.env.local', '.env.production', '.env']) {
    const file = path.join(root, name);
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (!m || env[m[1]] !== undefined) continue;
      const quoted = /^(["'])(.*?)\1/.exec(m[2]);
      env[m[1]] = quoted ? quoted[2] : m[2].replace(/\s+#.*$/, '');
    }
  }
  return env;
}

function versionProblems(root) {
  const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
  const one = (text, re) => re.exec(text)?.[1] ?? 'missing';
  const config = read('app.config.js');
  const gradle = read('android/app/build.gradle');
  const lock = JSON.parse(read('package-lock.json'));
  const names = {
    'app.config.js': one(config, /^\s*version: '([^']+)'/m),
    'build.gradle': one(gradle, /versionName "([^"]+)"/),
    'package.json': JSON.parse(read('package.json')).version,
    'package-lock.json': lock.version,
    'package-lock.json root package': lock.packages?.['']?.version,
  };
  const codes = {
    'app.config.js': one(config, /versionCode: (\d+)/),
    'build.gradle': one(gradle, /versionCode (\d+)/),
  };
  const show = (o) => Object.entries(o).map(([k, v]) => `${k} ${v}`).join(', ');
  const problems = [];
  if (new Set(Object.values(names)).size > 1) problems.push(`Version names differ: ${show(names)}`);
  if (new Set(Object.values(codes)).size > 1) problems.push(`Version codes differ: ${show(codes)}`);
  return problems;
}

function releaseProblems(root, processEnv, { allowTestUnlock = false } = {}) {
  const env = releaseEnv(root, processEnv);
  const problems = versionProblems(root);
  if (env.EXPO_PUBLIC_PRO_TEST_UNLOCK === 'true' && !allowTestUnlock) {
    problems.push(
      'EXPO_PUBLIC_PRO_TEST_UNLOCK=true gives everyone Pro for free. Remove it, or pass -PallowTestUnlock=true for a private test APK.'
    );
  }
  // Expo reads APIs from the build environment; without these the
  // release opens but cannot sign in or start a drive.
  for (const name of ['EXPO_PUBLIC_SUPABASE_URL', 'EXPO_PUBLIC_API_URL']) {
    if (!/^https:\/\//.test(env[name] ?? '') || /your-/.test(env[name])) problems.push(`${name} is missing or a placeholder.`);
  }
  if (/^your-/.test(env.EXPO_PUBLIC_SPOTIFY_CLIENT_ID ?? '')) {
    problems.push('EXPO_PUBLIC_SPOTIFY_CLIENT_ID is still the example value.');
  }
  return problems;
}

module.exports = { releaseEnv, releaseProblems, versionProblems };

if (require.main === module) {
  const problems = releaseProblems(path.resolve(__dirname, '..'), process.env, {
    allowTestUnlock: process.argv.includes('--allow-test-unlock'),
  });
  if (problems.length > 0) {
    console.error(`Release build stopped:\n- ${problems.join('\n- ')}`);
    process.exit(1);
  }
  console.log('Release gate passed.');
}
