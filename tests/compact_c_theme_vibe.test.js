// Compact C selector + custom-message overlay spot + map theme sync
// (user picks 2026-12-30). Source-pinned like sibling UI tests.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('Compact C named rows replace number chips', () => {
  const dest = read('frontend/src/screens/DestinationScreen.tsx');
  for (const name of ['Pair', 'Trio', 'Group', 'Full convoy']) {
    assert.ok(dest.includes(`name: '${name}'`), name);
  }
  assert.ok(dest.includes('height: 56'), 'slim 56dp rows');
  assert.ok(!dest.includes('driverCountChip'), 'old chips gone');
  assert.ok(dest.includes('GROUP_LOCATION_CONSENT'), 'consent kept');
  assert.ok(dest.includes('accessibilityState={{ selected: active }}'));
});

test('custom message: sheet closes and box clears before send', () => {
  const sheet = read('frontend/src/components/StatusSheet.tsx');
  const handler = sheet.slice(sheet.indexOf('const handleSendCustomMessage'));
  const clear = handler.indexOf("setCustomText('')");
  const close = handler.indexOf('onClose()');
  const send = handler.indexOf('onSendMessage(trimmed');
  assert.ok(clear > -1 && close > clear && send > close, 'clear -> close -> send');
  assert.ok(handler.includes('setCustomText(trimmed)'), 'failure restores text');
  const screen = read('frontend/src/screens/ActiveDriveScreen.tsx');
  assert.ok(screen.includes("type: 'message'"), 'same vibe overlay queue');
});

test('map theme sync: theme wins, override session-only', () => {
  const bar = read('frontend/src/components/MapActionBar.tsx');
  assert.ok(bar.includes('export function resolveMapStyleId'));
  assert.ok(bar.includes("return isDark ? 'dark' : 'liberty'"));
  assert.ok(bar.includes('setOverride(null)'), 'theme switch clears override');
  assert.ok(!bar.includes('AsyncStorage.'), 'no persistence read/write');
});
