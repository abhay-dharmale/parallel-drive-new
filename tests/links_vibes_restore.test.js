// Full audit 2026-12-29: invite links during a drive, vibes lost in
// the cooldown, and what "Restore purchases" says after a web payment.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadGraph, readSrc } = require('./helpers/harness');

const nav = readSrc('frontend/src/navigation/RootNavigator.tsx');
const screen = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');

test('an invite link never leaves a live or waiting drive', () => {
  const { inviteLinkAction } = loadGraph('frontend/src/utils/inviteLink.ts', { pkgRoot: 'frontend' });
  assert.equal(inviteLinkAction('ABC234', null), 'join');
  assert.equal(inviteLinkAction('ABC234', { code: 'XYZ789', status: 'ended' }), 'join');
  assert.equal(inviteLinkAction('ABC234', { code: 'XYZ789', status: 'active' }), 'busy');
  assert.equal(inviteLinkAction('ABC234', { code: 'XYZ789', status: 'waiting' }), 'busy');
  assert.equal(inviteLinkAction('ABC234', { code: 'abc234', status: 'active' }), 'already-in');
});

test('one place handles links: the library cannot open Join by itself', () => {
  assert.doesNotMatch(nav, /<NavigationContainer[^>]*linking/);
  assert.doesNotMatch(nav, /lastProcessedUrlRef/, 'tapping the same link again must work');
  assert.match(nav, /if \(!incomingUrl \|\| !navigatorShown\) return;/, 'a link during start-up is kept');
});

test('cooldown swallows only the same vibe to the same driver', () => {
  const { createVibeRepeatGuard } = loadGraph('frontend/src/utils/vibeThrottle.ts', { pkgRoot: 'frontend' });
  const guard = createVibeRepeatGuard(2000);
  assert.equal(guard.isRepeat('👋', null, 1000), false);
  guard.sent('👋', null, 1000);
  assert.equal(guard.isRepeat('👋', null, 1500), true);
  assert.equal(guard.isRepeat('✋', null, 1500), false, 'Slow Down right after Wave must go out');
  assert.equal(guard.isRepeat('👋', 'ana', 1500), false, 'another driver');
  assert.equal(guard.isRepeat('👋', null, 3000), false);
  guard.sent('✋', null, 4000);
  guard.failed('✋', null);
  assert.equal(guard.isRepeat('✋', null, 4100), false, 'a failed send can be retried at once');
  assert.match(screen, /vibeRepeatRef\.current\.isRepeat\(emoji, targetUserId/);
});

const purchases = (authFetch) => loadGraph('frontend/src/services/purchaseService.ts', {
  pkgRoot: 'frontend',
  stubs: {
    'react-native': { Linking: {}, Platform: { OS: 'android' } },
    'expo-web-browser': {},
    'react-native-purchases': { __esModule: true, default: {} },
    'expo-secure-store': { getItemAsync: async () => null, setItemAsync: async () => {}, deleteItemAsync: async () => {} },
    'frontend/src/services/supabaseClient': { API_URL: '', authFetch },
  },
});

test('restore after a web payment: says what the server answered', async () => {
  global.__DEV__ = false;
  const none = await purchases(async () => ({ ok: true, json: async () => ({ isPro: false }) })).restorePurchases();
  assert.equal(none.isPro, false);
  assert.match(none.error, /No active Pro/);
  const offline = await purchases(async () => { throw new Error('net'); }).restorePurchases();
  assert.equal(offline.isPro, false);
  assert.match(offline.error, /connection/i);
});
