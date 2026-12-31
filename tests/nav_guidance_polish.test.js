// Turn guidance, camera and drive notification (2026-12-31).
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadGraph, loadTsModule, readSrc, tick } = require('./helpers/harness');

console.warn = () => {};
const nav = loadTsModule('frontend/src/utils/navGuidance.ts');

// ── Turn arrows and words ───────────────────────────────────────

test('turn arrows: U-turn, keep and roundabout are not shown as another turn', () => {
  const icon = nav.maneuverIconName;
  assert.equal(icon('turn', 'uturn'), 'u-turn');
  assert.equal(icon('turn', 'u-turn'), 'u-turn');
  assert.equal(icon('fork', 'slight left'), 'keep-left');
  assert.equal(icon('turn', 'slight right'), 'keep-right');
  assert.equal(icon('turn', 'sharp left'), 'turn-left');
  assert.equal(icon('roundabout', 'right'), 'roundabout');
  assert.equal(icon('arrive', 'left'), 'finish-flag');
  assert.equal(icon('new name', 'straight'), 'go-straight');
});

// ── Guidance ────────────────────────────────────────────────────

const LEFT = { name: 'MG Road', distanceMeters: 500, maneuver: { type: 'turn', modifier: 'left', instruction: 'Turn left onto MG Road' } };
const ARRIVE = { name: '', distanceMeters: 0, maneuver: { type: 'arrive', instruction: 'You have arrived at your destination' } };
const names = { destinationName: 'Lonavala', partnerName: 'Riya', hasDestination: true };

/** Everything said while driving up to one step at a steady speed. */
function approach(step, { kmh, from, isLast = false, tickMs = 1000 }) {
  const spoken = { far: -1, near: -1 };
  const said = [];
  const v = kmh / 3.6;
  for (let d = from; d > 0; d -= (v * tickMs) / 1000) {
    const p = nav.nextPrompt({ step, stepIndex: 1, isLast, distanceMeters: d, speedMps: v, spoken, ...names });
    if (p) { spoken[p.stage] = 1; if (p.stage === 'near') spoken.far = 1; said.push({ at: Math.round(d), text: p.text }); }
  }
  return said;
}

test('each turn is announced early enough and again at the turn', () => {
  for (const kmh of [15, 40, 90, 120]) {
    const said = approach(LEFT, { kmh, from: 2000 });
    assert.equal(said.length, 2, `${kmh} km/h: ${JSON.stringify(said)}`);
    const seconds = said.map((s) => s.at / (kmh / 3.6));
    assert.ok(seconds[0] >= 15 && seconds[0] <= 45, `${kmh} km/h early: ${seconds[0]} s`);
    assert.ok(seconds[1] >= 3 && seconds[1] <= 12, `${kmh} km/h at the turn: ${seconds[1]} s`);
    assert.match(said[0].text, /^In .+, turn left onto MG Road$/);
    assert.equal(said[1].text, 'Turn left onto MG Road');
  }
  assert.equal(approach(LEFT, { kmh: 40, from: 40 }).length, 1, 'a turn seen late is said once');
});

test('nobody is told they have arrived before they have', () => {
  const said = approach(ARRIVE, { kmh: 50, from: 3000, isLast: true });
  assert.deepEqual(said.map((s) => s.text.replace(/^In .+?, /, '')), ['you will arrive at Lonavala']);
  const via = approach(ARRIVE, { kmh: 50, from: 3000, isLast: false });
  assert.ok(via.every((s) => !/arrived|destination/.test(s.text)), JSON.stringify(via));
  assert.match(via[0].text, /you will reach Riya$/);
});

const view = (over) => nav.guidanceView({
  steps: [LEFT, ARRIVE], stepIndex: 0, distanceToNextMeters: 300, arrived: false,
  updating: false, offRoute: false, gpsLost: false, ...names, ...over,
});

test('the turn card never shows a stale, empty or untrue line', () => {
  assert.deepEqual(view(), { icon: 'turn-left', title: 'Turn left onto MG Road', distance: 'in 300 m', then: { icon: 'finish-flag', text: 'Arrive at Lonavala' } });
  const last = view({ stepIndex: 1, distanceToNextMeters: 2000 });
  assert.equal(last.title, 'Arrive at Lonavala');
  assert.equal(last.then, null, 'no empty "Then"');
  for (const [state, title] of [[{ gpsLost: true }, 'GPS signal lost'], [{ offRoute: true }, 'Finding a new route…'], [{ updating: true }, 'Updating route…']]) {
    const v = view(state);
    assert.equal(v.title, title);
    assert.equal(v.distance, null);
    assert.equal(v.then, null);
  }
  assert.equal(view({ arrived: true, gpsLost: true }).title, 'You have arrived at Lonavala');
  assert.equal(view({ arrived: true, hasDestination: false }).title, 'You have met Riya');
});

test('distances read well at every length', () => {
  assert.deepEqual([12.4, 96, 104, 996, 1040, 12_345, 123_456].map(nav.formatNavDistance),
    ['10 m', '100 m', '100 m', '1.0 km', '1.0 km', '12 km', '123 km']);
});

test('camera looks further ahead at speed and does not flutter', () => {
  assert.equal(nav.followZoom(0, null), 17.5);
  assert.ok(nav.followZoom(100 / 3.6, null) <= 16);
  let zoom = null;
  const seen = new Set();
  for (let i = 0; i < 60; i++) { zoom = nav.followZoom((60 + (i % 2)) / 3.6, zoom); seen.add(zoom); }
  assert.equal(seen.size, 1);
  assert.equal(nav.followZoom(null, 16.2), 16.2, 'speed unknown keeps the view');
});

// ── Notification ────────────────────────────────────────────────

test('drive notification: next turn, true button names, no dead buttons', async () => {
  const shown = [];
  const categories = {};
  const drive = loadTsModule('frontend/src/services/driveNotificationService.ts', {
    'expo-notifications': {
      AndroidImportance: {}, AndroidNotificationVisibility: {},
      setNotificationHandler() {}, setNotificationChannelAsync: async () => {},
      setNotificationCategoryAsync: async (id, a) => { categories[id] = a.map((x) => x.buttonTitle); },
      getPermissionsAsync: async () => ({ granted: true }),
      scheduleNotificationAsync: async (n) => { shown.push(n.content); },
      dismissNotificationAsync: async () => {}, cancelScheduledNotificationAsync: async () => {},
    },
    'react-native': { Platform: { OS: 'android' } },
    './interruptionNotifications': { INTERRUPTION_OPEN_ACTION_ID: 'open' },
    './notificationSettingsService': { getNotificationPreferences: async () => ({}) },
  });
  await drive.showOrUpdateDriveNotification({});
  assert.equal(shown.at(-1).categoryIdentifier, undefined, 'no song, no music buttons');
  await drive.showOrUpdateDriveNotification({ songTitle: 'S', isPlaying: true });
  assert.deepEqual(categories[shown.at(-1).categoryIdentifier], ['Previous', 'Pause', 'Next']);
  await drive.showOrUpdateDriveNotification({ songTitle: 'S', isPlaying: false });
  assert.deepEqual(categories[shown.at(-1).categoryIdentifier], ['Previous', 'Play', 'Next']);
  await drive.setDriveNavigationLine('Turn left · 300 m');
  assert.match(shown.at(-1).body, /^Turn left · 300 m\nS$/);
  const count = shown.length;
  await drive.setDriveNavigationLine('Turn left · 300 m');
  assert.equal(shown.length, count, 'same line is not shown twice');
  await drive.setDriveNavigationLine(null);
  assert.equal(shown.at(-1).body, 'S');
});

test('notification distance changes in steps, not on every fix', () => {
  const lines = new Set();
  for (let d = 5000; d > 0; d -= 25) lines.add(nav.navNotificationLine({ title: 'Turn left', distanceMeters: d }));
  assert.ok(lines.size <= 18, `${lines.size} updates in 5 km`);
});

// ── Wiring ──────────────────────────────────────────────────────

test('wiring: screen, context and music tab use the above', () => {
  const screen = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
  for (const use of ['nextPrompt(', 'guidanceView(', 'speakGuidance(', 'setDriveNavigationLine(', 'useKeepAwakeWhile(', 'loadVoiceGuidance(']) assert.ok(screen.includes(use), use);
  assert.doesNotMatch(screen, /Speech\.speak\(/);
  const map = readSrc('frontend/src/components/DriveMap.tsx');
  assert.match(map, /followZoom\(/);
  assert.match(map, /easing: 'linear'/);
  const ctx = readSrc('frontend/src/context/AppContext.tsx');
  for (const use of ['presentReceiverIds(', 'stallGuard.read(', 'nudging: rateNudgedRef.current', 'alignToleranceMs(']) assert.ok(ctx.includes(use), use);
  const tab = readSrc('frontend/src/components/MusicTab.tsx');
  assert.match(tab, /resumeMarginMs\(/);
});

