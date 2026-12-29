// Full audit 2026-12-29: what we tell people about their location, and
// the "Where to?" screen while the car is already moving.
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadGraph, readSrc } = require('./helpers/harness');

test('no page says the exact location is hidden: it is shared with the drive', () => {
  for (const file of ['backend/src/app.ts', 'README.md', 'frontend/app.config.js']) {
    const text = readSrc(file);
    assert.doesNotMatch(text, /never shown to your partner|without revealing exact/i, file);
  }
  assert.match(readSrc('backend/src/app.ts'), /Everyone in the drive can see your exact live location/);
  assert.match(readSrc('README.md'), /exact live location/);
});

test('the Back button is not consent to the privacy terms', () => {
  assert.doesNotMatch(readSrc('frontend/src/components/PrivacyDisclosureModal.tsx'), /onRequestClose=\{onAcknowledge\}/);
});

test('route preview keeps its start point until the car has really moved', () => {
  const { previewOrigin, keepPickedRoute } = loadGraph('frontend/src/utils/previewRoute.ts', { pkgRoot: 'frontend' });
  const start = { latitude: 18.52, longitude: 73.85 };
  const step = (m) => ({ latitude: 18.52 + m / 111_320, longitude: 73.85 });
  assert.equal(previewOrigin(null, null), null);
  assert.equal(previewOrigin(null, start), start);
  let held = start;
  let changes = 0;
  for (let m = 10; m <= 1000; m += 10) {
    const next = previewOrigin(held, step(m));
    if (next !== held) changes += 1;
    held = next;
  }
  assert.equal(changes, 3, '1 km of driving: 3 refetches, it was one per position');
  assert.equal(keepPickedRoute('b', [{ id: 'a', isPrimary: true }, { id: 'b' }]), 'b');
  assert.equal(keepPickedRoute('gone', [{ id: 'x' }, { id: 'a', isPrimary: true }]), 'a');
  assert.equal(keepPickedRoute(null, []), null);
});

test('clearing the search box drops the search still on its way', () => {
  const src = readSrc('frontend/src/screens/DestinationScreen.tsx');
  const fn = src.slice(src.indexOf('const handleQueryChange'), src.indexOf('// Fetch route options'));
  assert.ok(fn.indexOf('++searchRequestRef.current') < fn.indexOf('text.trim().length < 2'));
});

test('release builds ask for ARM only: excludes lose to React Native pickFirsts', () => {
  const gradle = readSrc('frontend/android/app/build.gradle');
  const at = gradle.indexOf("ext.reactNativeArchitectures = 'armeabi-v7a,arm64-v8a'");
  assert.ok(at > -1, 'architecture list narrowed for release tasks');
  assert.ok(fs.existsSync(path.join(__dirname, '../frontend/android/gradle.properties')));
});

test('the paywall Privacy link has a page, saying the same as the app', () => {
  const { PRIVACY_PAGE_HTML } = loadGraph('backend/src/privacyPage.ts', { pkgRoot: 'backend' });
  const modal = readSrc('frontend/src/components/PrivacyDisclosureModal.tsx');
  assert.match(readSrc('backend/src/app.ts'), /app\.get\('\/privacy'/);
  for (const fact of [/exact live location while the drive is active/, /iTunes search/, /never your card or UPI details/]) {
    assert.match(PRIVACY_PAGE_HTML, fact);
    assert.match(modal, fact);
  }
});
