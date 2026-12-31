// Abhay's yes to all five design-audit recommendations
// (2026-12-30): no auto-dark, far-apart position limit, honest
// privacy label, blue main / sage rest, mockups 1-3 applied.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadGraph, readSrc } = require('./helpers/harness');

const cad = loadGraph('frontend/src/services/locationCadence.ts', {
  pkgRoot: 'frontend',
});
const dark = loadGraph('frontend/src/utils/darkMapStyle.ts', {
  pkgRoot: 'frontend',
});

test('1. partner connecting never switches the theme', () => {
  const screen = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
  assert.ok(!screen.includes('Auto-switch to midnight'));
  assert.ok(!screen.includes("setMode('dark')"));
});

test('2. far apart sends far fewer live position messages', () => {
  const base = {
    speedMps: 25, // highway
    partnerGapM: 5000,
    navigating: true,
    meeting: false,
    screenOn: true,
    quality: 'live',
  };
  const far = cad.locationCadence(base);
  assert.equal(far.minIntervalMs, 8000);
  assert.equal(far.minDisplacementM, 200);
  // 1s fixes at 25 m/s: displacement gate opens at 200 m = 8 s,
  // so ~450 sends/hr instead of ~3,600 (over 75% fewer).
  assert.equal(
    cad.shouldBroadcastFix({
      cadence: far,
      nowMs: 4000,
      lastBroadcastAtMs: 0 + 1,
      displacementM: 100,
    }),
    false
  );
  // Close / meet freshness is untouched.
  assert.equal(
    cad.locationCadence({ ...base, partnerGapM: 300 }).minIntervalMs,
    1000
  );
  assert.equal(
    cad.locationCadence({ ...base, meeting: true }).minIntervalMs,
    1000
  );
  assert.equal(
    cad.locationCadence({ ...base, navigating: false, partnerGapM: 1500 })
      .minIntervalMs,
    4000
  );
});

test('3. privacy label says only what is true', () => {
  const modal = readSrc('frontend/src/components/PrivacyDisclosureModal.tsx');
  assert.ok(modal.includes('YOUR GROUP SEES YOUR LOCATION'));
  assert.ok(!modal.includes('ENCRYPTED & PRIVATE'));
});

test('4+5b. blue main action, sage rest, deeper dark blue passes contrast', () => {
  const btn = readSrc('frontend/src/components/AppButton.tsx');
  assert.ok(btn.includes("'#3F63E8'"), 'deeper dark blue');
  assert.ok(btn.includes('rgba(154,167,155,0.22)'), 'sage secondary');
  const luminance = (hex) => {
    const [r, g, b] = [1, 3, 5]
      .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = 1.05 / (luminance('#3F63E8') + 0.05);
  assert.ok(ratio >= 4.5, `white on #3F63E8 is ${ratio.toFixed(2)}:1`);
});

test('5a. driver rows: names line up, dots are map colours', () => {
  const dest = readSrc('frontend/src/screens/DestinationScreen.tsx');
  assert.ok(
    dest.includes(
      "const DRIVER_DOT_COLORS = ['#1B46F5', '#10B981', '#F43F5E', '#06B6D4', '#84CC16']"
    )
  );
  assert.ok(/driverAvatars: \{[^}]*width: 84/.test(dest));
});

test('5c. dark map recolours to navy with lighter roads', () => {
  const style = {
    sources: { openmaptiles: { type: 'vector', url: 'x' } },
    layers: [
      { id: 'background', type: 'background', paint: { 'background-color': 'rgb(12,12,12)' } },
      { id: 'water', type: 'fill', paint: { 'fill-color': '#111' } },
      { id: 'highway_minor', type: 'line', paint: { 'line-color': '#181818' } },
      { id: 'highway_major_inner', type: 'line', paint: { 'line-color': '#111' } },
      { id: 'place_city', type: 'symbol', paint: { 'text-color': '#666' } },
    ],
  };
  const out = dark.navyDarkMapStyle(style);
  const byId = Object.fromEntries(out.layers.map((l) => [l.id, l.paint]));
  assert.equal(byId.background['background-color'], '#0B1226');
  assert.equal(byId.highway_minor['line-color'], '#26304F');
  assert.equal(byId.highway_major_inner['line-color'], '#3A4670');
  assert.equal(byId.place_city['text-color'], '#A8B2D1');
  // Input untouched, sources preserved (attribution/tiles same).
  assert.equal(style.layers[0].paint['background-color'], 'rgb(12,12,12)');
  assert.deepEqual(out.sources, style.sources);
  const bar = readSrc('frontend/src/components/MapActionBar.tsx');
  assert.ok(bar.includes('loadNavyDarkMapStyle'));
});
