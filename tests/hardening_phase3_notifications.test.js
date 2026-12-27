// Hardening pass, Phase 3: system notifications
// (S10/T-086, S11/T-087, T-076, T-077, T-078).
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTsModule, readSrc, deferred, tick } = require('./helpers/harness');

console.warn = () => {};
const policy = loadTsModule('frontend/src/services/interruptionNotifications.ts');

const DEFAULTS = {
  inAppNotificationsEnabled: true, soundEnabled: true, vibrationEnabled: true, vibrationStrength: 'medium',
  categories: { session: true, route: true, music: true, vibe: true, network: true },
};
function world({ prefs = {}, hooks = {} } = {}) {
  const shade = new Map();
  const channels = new Map();
  const log = [];
  let handler;
  let onResponse;
  const N = {
    AndroidImportance: { HIGH: 4, DEFAULT: 3, LOW: 2 },
    AndroidNotificationVisibility: { PUBLIC: 1 },
    setNotificationHandler: (h) => { handler = h; },
    setNotificationChannelAsync: async (id, c) => { await hooks.channel?.(id); channels.set(id, c); },
    setNotificationCategoryAsync: async () => {},
    getPermissionsAsync: async () => { await hooks.permission?.(); return { granted: true }; },
    scheduleNotificationAsync: async (n) => { await hooks.schedule?.(n); log.push(`show:${n.identifier}`); shade.set(n.identifier, { ...n, date: Date.now() }); },
    dismissNotificationAsync: async (id) => { log.push(`dismiss:${id}`); shade.delete(id); },
    cancelScheduledNotificationAsync: async () => {},
    getPresentedNotificationsAsync: async () => { await hooks.presented?.(); return [...shade.values()].map((n) => ({ date: n.date, request: { identifier: n.identifier } })); },
    addNotificationResponseReceivedListener: (fn) => { onResponse = fn; return { remove() {} }; },
  };
  const settings = { getNotificationPreferences: async () => ({ ...DEFAULTS, ...prefs, categories: { ...DEFAULTS.categories, ...prefs.categories } }) };
  const stubs = {
    'expo-notifications': N, 'react-native': { Platform: { OS: 'android' } },
    './interruptionNotifications': policy, './notificationSettingsService': settings,
  };
  const interruption = loadTsModule('frontend/src/services/interruptionNotificationService.ts', stubs);
  const drive = loadTsModule('frontend/src/services/driveNotificationService.ts', stubs);
  return { shade, channels, log, interruption, drive, get handler() { return handler; }, respond: (r) => onResponse(r) };
}
const notice = (kind, over = {}) => ({
  kind, identifier: `pd-interruption-${kind}`, title: 'T', body: 'B', channelId: 'drive-alerts', ...over,
});
const settle = async () => { for (let i = 0; i < 12; i++) await tick(); };

test('T-087 S11: a switched-off category sends no system notice; drive ended always does', async () => {
  const off = world({ prefs: { categories: { session: false, route: false, music: false, vibe: false, network: false } } });
  for (const kind of ['partner_quiet', 'participant_joined', 'sync_lost', 'destination_changed', 'route_changed', 'vibe_message', 'music_stopped']) {
    await off.interruption.presentInterruptionNotice(notice(kind));
  }
  assert.deepEqual([...off.shade.keys()], []);
  await off.interruption.presentInterruptionNotice(notice('partner_ended'));
  assert.equal(off.shade.size, 1);

  const one = world({ prefs: { categories: { vibe: false } } });
  await one.interruption.presentInterruptionNotice(notice('vibe_message'));
  await one.interruption.presentInterruptionNotice(notice('partner_quiet'));
  assert.deepEqual([...one.shade.keys()], ['pd-interruption-partner_quiet']);
});

test('T-087 S11: sound and vibration switches reach system notices', async () => {
  for (const [soundEnabled, vibrationEnabled] of [[true, true], [false, true], [true, false], [false, false]]) {
    const w = world({ prefs: { soundEnabled, vibrationEnabled } });
    await w.interruption.presentInterruptionNotice(notice('partner_quiet'));
    const shown = w.shade.get('pd-interruption-partner_quiet');
    const channel = w.channels.get(shown.trigger.channelId);
    assert.ok(channel, 'its channel exists');
    assert.equal(Boolean(channel.sound), soundEnabled);
    assert.equal(channel.enableVibrate, vibrationEnabled);
    assert.equal(channel.importance, 4, 'still a heads-up alert');
    if (soundEnabled && vibrationEnabled) assert.equal(shown.trigger.channelId, 'drive-alerts', 'default channel unchanged');
    await w.drive.ensureDriveNotificationSetup();
    const shownLive = await w.handler.handleNotification({ request: { content: { data: { pdKind: 'x' } } } });
    assert.equal(shownLive.shouldPlaySound, soundEnabled);
  }
});

test('T-077: a failed setup is tried again', async () => {
  let fail = true;
  const w = world({ hooks: { channel: async () => { if (fail) throw new Error('busy'); } } });
  await w.interruption.presentInterruptionNotice(notice('partner_quiet'));
  assert.equal(w.channels.size, 0);
  fail = false;
  await w.interruption.presentInterruptionNotice(notice('sync_lost'));
  assert.ok(w.channels.has('drive-alerts'));
});

test('T-078: a dismissal is never overtaken by the notice it dismisses', async () => {
  const gate = deferred();
  const w = world({ hooks: { schedule: () => gate.promise } });
  const showing = w.interruption.presentInterruptionNotice(notice('partner_quiet'));
  await settle();
  w.interruption.dismissInterruptionIdentifier('pd-interruption-partner_quiet');
  gate.resolve();
  await showing;
  await settle();
  assert.equal(w.shade.size, 0);
});

test('T-078: the drive-start sweep spares notices of the new drive', async () => {
  const w = world();
  w.shade.set('pd-interruption-vibe_message:old', { identifier: 'pd-interruption-vibe_message:old', date: Date.now() - 60_000 });
  w.interruption.dismissInterruptionNotices();
  await w.interruption.presentInterruptionNotice(notice('vibe_message', { identifier: 'pd-interruption-vibe_message:new' }));
  await settle();
  assert.deepEqual([...w.shade.keys()], ['pd-interruption-vibe_message:new']);
});

test('T-076/T-085: an update in flight cannot bring the drive notification back', async () => {
  for (const step of ['permission', 'schedule']) {
    const gate = deferred();
    const w = world({ hooks: { [step]: () => gate.promise } });
    const showing = w.drive.showOrUpdateDriveNotification({ songTitle: 'A' });
    await settle();
    w.drive.dismissDriveNotification();
    gate.resolve();
    await showing;
    await settle();
    assert.equal(w.shade.size, 0, step);
  }
});

test('T-076: a failed drive notification is shown on the next update', async () => {
  let fail = true;
  const w = world({ hooks: { schedule: async () => { if (fail) throw new Error('x'); } } });
  await w.drive.showOrUpdateDriveNotification({ songTitle: 'A' });
  fail = false;
  await w.drive.showOrUpdateDriveNotification({ songTitle: 'A' });
  assert.equal(w.shade.size, 1);
});

const response = (actionIdentifier, identifier, data) => ({ actionIdentifier, notification: { request: { identifier, content: { data } } } });

test('T-086 S10: which taps open the drive', async () => {
  const w = world();
  await w.drive.showOrUpdateDriveNotification({});
  const sticky = w.shade.get(w.drive.DRIVE_NOTIFICATION_ID);
  assert.equal(sticky.content.data?.screen, 'ActiveDrive', 'survives a cold start');
  const opens = w.drive.responseOpensDrive;
  const BODY = 'expo.modules.notifications.actions.DEFAULT';
  assert.equal(opens(response(BODY, w.drive.DRIVE_NOTIFICATION_ID, undefined)), true);
  assert.equal(opens(response(BODY, 'pd-interruption-x', { screen: 'ActiveDrive' })), true);
  assert.equal(opens(response('pd-open-drive', 'pd-interruption-x', {})), true);
  assert.equal(opens(response('pd-next', w.drive.DRIVE_NOTIFICATION_ID, { screen: 'ActiveDrive' })), false, 'Next only changes the song');
  assert.equal(opens(response(BODY, 'other', {})), false);
  assert.equal(opens(null), false);
});

test('T-086 S10: a tap before the drive is restored is kept and used once', () => {
  const w = world();
  let live = false;
  let opened = 0;
  w.drive.registerOpenDriveHandler(() => { if (!live) return false; opened += 1; return true; });
  w.drive.requestOpenDrive();
  assert.equal(opened, 0);
  live = true;
  w.drive.replayPendingOpenDrive();
  w.drive.replayPendingOpenDrive();
  assert.equal(opened, 1);
});

test('T-087: damaged or racing preferences load safely', async () => {
  const load = (getItem) => loadTsModule('frontend/src/services/notificationSettingsService.ts', {
    '@react-native-async-storage/async-storage': { __esModule: true, default: { getItem, setItem: async () => {} } },
    'expo-haptics': {}, 'react-native': { Vibration: {}, Platform: { OS: 'android' }, NativeModules: {} },
    './soundService': { playVibeSound: async () => {} },
  });
  for (const raw of ['{bad', 'null', '[]', '{"soundEnabled":"no","vibrationStrength":"huge","categories":{"vibe":0}}']) {
    const p = await load(async () => raw).getNotificationPreferences();
    assert.deepEqual(p, DEFAULTS, raw);
  }
  const gate = deferred();
  const s = load(() => gate.promise);
  const first = s.getNotificationPreferences();
  await s.saveNotificationPreferences({ ...DEFAULTS, soundEnabled: false });
  gate.resolve(JSON.stringify(DEFAULTS));
  await first;
  assert.equal((await s.getNotificationPreferences()).soundEnabled, false, 'a slow first read keeps the new choice');
  const copy = await s.getNotificationPreferences();
  copy.categories.vibe = false;
  assert.equal((await s.getNotificationPreferences()).categories.vibe, true);
});

test('T-080: the battery prompt — once a day, never after the drive or over another app', async () => {
  const run = async ({ stored = null, optimised = [true, true], duringWait = () => {}, needed = () => true } = {}) => {
    const kv = { v: stored };
    const intents = [];
    const app = { currentState: 'active' };
    const answers = [...optimised];
    const { maybeRequestBatteryExemption } = loadTsModule('frontend/src/services/batteryExemption.ts', {
      'react-native': { AppState: app, Platform: { OS: 'android' }, Linking: { sendIntent: async (a) => { intents.push(a); } } },
      '@react-native-async-storage/async-storage': { __esModule: true, default: { getItem: async () => kv.v, setItem: async (_k, v) => { kv.v = v; } } },
      'expo-constants': { __esModule: true, default: { expoConfig: { android: { package: 'app' } } } },
      'expo-battery': { isBatteryOptimizationEnabledAsync: async () => answers.shift() },
    }, { setTimeout: (fn) => { duringWait(app); fn(); } });
    await maybeRequestBatteryExemption(needed);
    return intents.length;
  };
  const now = Date.now();
  assert.equal(await run(), 1);
  assert.equal(await run({ stored: 'true' }), 1, 'old flag');
  assert.equal(await run({ stored: String(now - 23 * 3600_000) }), 0);
  assert.equal(await run({ stored: String(now - 25 * 3600_000) }), 1);
  assert.equal(await run({ stored: String(now + 90 * 24 * 3600_000) }), 1, 'clock was wrong back then');
  assert.equal(await run({ optimised: [false] }), 0, 'already granted');
  assert.equal(await run({ optimised: [true, false] }), 0, 'granted during the wait');
  assert.equal(await run({ duringWait: (app) => { app.currentState = 'background'; } }), 0);
  assert.equal(await run({ needed: () => false }), 0, 'the drive ended during the wait');
});
