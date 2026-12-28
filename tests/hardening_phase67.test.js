// Hardening pass, Phases 6 and 7: quick vibes (T-124, T-125), trip
// dates (T-194), and what may be released (T-196, T-197, T-200).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { repoRoot, loadGraph, readSrc, tick } = require('./helpers/harness');

// ── Quick vibe bar, really rendered ─────────────────────────────────
function bar(props) {
  const mod = loadGraph('frontend/src/components/DriverVibeBar.tsx', { pkgRoot: 'frontend', stubs: {
    'react-native': { View: 'View', Text: 'Text', TouchableOpacity: 'Button', StyleSheet: { create: (s) => s } },
    'frontend/src/components/AppIcon': { __esModule: true, default: 'Icon' },
  } });
  const all = [];
  const walk = (n) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (n === null || typeof n !== 'object') return;
    all.push(n);
    walk(n.props.children);
  };
  walk(mod.default.type({ isDark: false, lineColor: '#000', cobaltColor: '#00f', textColor: '#000', onSendVibe: async () => true, onMore() {}, ...props }));
  const text = (n) => (typeof n === 'string' ? n : Array.isArray(n) ? n.map(text).join('') : n?.props ? text(n.props.children) : '');
  return { buttons: all.filter((n) => n.type === 'Button'), text: all.filter((n) => n.type === 'Text').map((n) => text(n.props.children)) };
}

test('T-124 (S20): in a group the quick bar says it sends to everyone; a pair stays as it was', () => {
  const group = bar({ sendsToEveryone: true });
  assert.ok(group.text.includes('To everyone'));
  assert.equal(group.buttons[0].props.accessibilityLabel, 'Send jamming vibe to everyone');
  const pair = bar({});
  assert.ok(!pair.text.includes('To everyone'));
  assert.equal(pair.buttons[0].props.accessibilityLabel, 'Send jamming vibe');
});

test('T-125 (S20): a quick vibe that could not be sent tells the driver', async () => {
  let failed = 0;
  const press = async (send) => {
    bar({ onSendVibe: send, onSendFailed: () => { failed++; } }).buttons[1].props.onPress();
    await tick();
  };
  const sent = [];
  await press(async (...a) => { sent.push(a); return true; });
  assert.equal(failed, 0);
  assert.equal(sent[0][1], 'Low fuel');
  assert.equal(sent[0].length, 2, 'no target: everyone');
  await press(async () => false);
  await press(async () => { throw new Error('x'); });
  assert.equal(failed, 2);
});

test('T-124: the drive screen gives both bars the audience and the failure notice', () => {
  const ads = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
  const bars = ads.split('<DriverVibeBar').slice(1).map((s) => s.slice(0, s.indexOf('/>')));
  assert.equal(bars.length, 2);
  for (const b of bars) {
    assert.ok(b.includes('sendsToEveryone={rosterOthers.length > 1}'));
    assert.ok(b.includes('onSendFailed={handleQuickVibeFailed}'));
  }
  // T-138: the hidden Music layer must not be reachable by TalkBack.
  assert.ok(ads.includes("importantForAccessibility={activeTab === 'music' ? 'auto' : 'no-hide-descendants'}"));
});

// ── Trip dates ──────────────────────────────────────────────────────
test('T-194: trip days are right across clock changes and leap days', () => {
  const run = (tz, start, end) => JSON.parse(execFileSync(process.execPath, ['-e', `
    const { loadGraph } = require('./tests/helpers/harness');
    const { planTripPass } = loadGraph('frontend/src/utils/tripPass.ts', { pkgRoot: 'frontend' });
    const d = (s) => new Date(s + 'T12:00:00').getTime();
    console.log(JSON.stringify(planTripPass(d('${start}'), d('${end}'), d('${start}'))));
  `], { cwd: repoRoot, env: { ...process.env, TZ: tz }, encoding: 'utf8' }));
  assert.equal(run('Europe/Berlin', '2027-03-26', '2027-03-29').tripDays, 4);
  assert.equal(run('Europe/Berlin', '2027-10-29', '2027-11-01').tripDays, 4);
  assert.equal(run('Asia/Kolkata', '2028-02-27', '2028-03-01').tripDays, 4);
  const week = run('Asia/Kolkata', '2028-02-24', '2028-03-01');
  assert.deepEqual([week.tripDays, week.purchases, week.totalInr], [7, ['trip_1w'], 149]);
});

// ── Release gate ────────────────────────────────────────────────────
const gate = require(path.join(repoRoot, 'frontend/scripts/release-gate.js'));
const good = { EXPO_PUBLIC_SUPABASE_URL: 'https://x.supabase.co', EXPO_PUBLIC_API_URL: 'https://api.example' };

function copy(t, edits = {}, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'android/app'), { recursive: true });
  for (const f of ['app.config.js', 'package.json', 'package-lock.json', 'android/app/build.gradle']) {
    const text = readSrc(`frontend/${f}`);
    fs.writeFileSync(path.join(dir, f), edits[f] ? edits[f](text) : text);
  }
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), text);
  return dir;
}

test('T-196 (S19): every version number in the repo agrees, and drift is caught', (t) => {
  assert.deepEqual(gate.versionProblems(path.join(repoRoot, 'frontend')), []);
  const cases = {
    'android/app/build.gradle': [(s) => s.replace(/versionCode \d+/, 'versionCode 1'), /codes/],
    'app.config.js': [(s) => s.replace(/version: '[^']+'/, "version: '0.0.1'"), /names/],
    'package.json': [(s) => s.replace(/"version": "[^"]+"/, '"version": "0.0.1"'), /names/],
    'package-lock.json': [(s) => s.replace(/"version": "[^"]+"/, '"version": "0.0.1"'), /names/],
  };
  for (const [file, [change, want]] of Object.entries(cases)) {
    assert.match(gate.versionProblems(copy(t, { [file]: change })).join(), want, file);
  }
});

test('T-197 (S19): a local release refuses the free-Pro switch from any env file, and example values', (t) => {
  assert.deepEqual(gate.releaseProblems(copy(t), good), []);
  for (const file of ['.env', '.env.local', '.env.production', '.env.production.local']) {
    const dir = copy(t, {}, { [file]: 'A=1\nEXPO_PUBLIC_PRO_TEST_UNLOCK="true" # testing\n' });
    assert.match(gate.releaseProblems(dir, good).join(), /TEST_UNLOCK/, file);
    assert.deepEqual(gate.releaseProblems(dir, good, { allowTestUnlock: true }), []);
  }
  assert.match(gate.releaseProblems(copy(t), { ...good, EXPO_PUBLIC_PRO_TEST_UNLOCK: 'true' }).join(), /TEST_UNLOCK/);
  const example = copy(t, {}, { '.env': readSrc('frontend/.env.example') });
  const problems = gate.releaseProblems(example, {}).join();
  for (const name of ['SUPABASE_URL', 'SPOTIFY']) assert.match(problems, new RegExp(name));
});

test('T-197 (S19): Gradle runs the gate for release builds; EAS refuses example Play keys', () => {
  const gradle = readSrc('frontend/android/app/build.gradle');
  assert.match(gradle, /whenReady[\s\S]*scripts\/release-gate\.js/);
  const cfg = path.join(repoRoot, 'frontend/app.config.js');
  const builds = (key) => {
    try {
      execFileSync(process.execPath, ['-e', `require(${JSON.stringify(cfg)})`], { stdio: 'pipe', env: { ...process.env, EAS_BUILD_PROFILE: 'production', EAS_BUILD_PLATFORM: 'android', EXPO_PUBLIC_PRO_TEST_UNLOCK: '', EXPO_PUBLIC_REVENUECAT_GOOGLE_KEY: key } });
      return true;
    } catch { return false; }
  };
  assert.equal(builds('goog_abc'), true);
  for (const bad of ['your-revenuecat-google-key-here', 'goog_demo_key', 'appl_abc', '']) assert.equal(builds(bad), false, bad);
});

test('T-198/T-199: release signing never falls back to debug; app links name this app only', () => {
  const gradle = readSrc('frontend/android/app/build.gradle');
  const release = gradle.slice(gradle.indexOf('buildTypes {'));
  assert.match(release, /release \{\s*signingConfig signingConfigs\.release/);
  assert.match(gradle, /throw new GradleException\("Release build signing failed/);
  const app = readSrc('backend/src/app.ts');
  const links = app.slice(app.indexOf('assetlinks.json'), app.indexOf('APPLE UNIVERSAL'));
  assert.ok(links.includes("package_name: 'com.abhaydharmale.paralleldrive'"));
  assert.equal(links.match(/(?:[0-9A-F]{2}:){31}[0-9A-F]{2}/g).length, 2);
  assert.ok(readSrc('frontend/app.config.js').includes("package: 'com.abhaydharmale.paralleldrive'"));
});

test('T-201: every backend setting used by the server is documented', () => {
  const doc = readSrc('backend/.env.example');
  for (const name of ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET', 'YOUTUBE_USER_DAILY_SEARCH_CAP']) assert.ok(doc.includes(name), name);
});

test('T-204: a server without group drives gives a pair, never a pretend group', () => {
  const { createdDriveSize } = loadGraph('frontend/src/utils/participants.ts', { pkgRoot: 'frontend' });
  assert.deepEqual(createdDriveSize(5, undefined), { size: 2, reduced: true });
  assert.deepEqual(createdDriveSize(5, 5), { size: 5, reduced: false });
  assert.deepEqual(createdDriveSize(2, undefined), { size: 2, reduced: false });
  assert.ok(readSrc('frontend/src/screens/DestinationScreen.tsx').includes('maxParticipants: created.size'));
});

test('T-200: release packages leave out the emulator-only x86 libraries', () => {
  const gradle = readSrc('frontend/android/app/build.gradle');
  assert.match(gradle, /withBuildType\('release'\)[\s\S]{0,80}jniLibs\.excludes\.addAll\('\*\*\/x86\/\*\*', '\*\*\/x86_64\/\*\*'\)/);
});
