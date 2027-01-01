// Live two-phone test of 1.0.40 (2027-01-01): what the drivers saw.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadGraph, readSrc } = require('./helpers/harness');

const fresh = (p) => loadGraph(p, { pkgRoot: 'frontend' });
const ctx = readSrc('frontend/src/context/AppContext.tsx');
const screen = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
const handlerOf = (name) => {
  const start = ctx.indexOf(`event: '${name}' }`);
  return ctx.slice(start, ctx.indexOf("channel.on('broadcast'", start));
};

test('a partner stopping navigation is announced once', () => {
  const stopped = handlerOf('navigation_stopped');
  const ended = handlerOf('navigation_ended');
  assert.doesNotMatch(stopped, /notify\(|interruptionEvent\(/, 'the stop signal is silent');
  assert.match(ended, /notify\(/);
  // Offline, only the last of the two signals is delivered.
  for (const h of [stopped, ended]) assert.match(h, /type: 'WITHDRAW_NAV_INVITE'/);
  // After an arrival was announced, closing the screen says nothing more.
  assert.match(screen, /!navArrivedRef\.current && channel && othersToTell/);
});

test('the top-left chip opens that driver, not the vibes', () => {
  const at = screen.indexOf('style={[\n                  styles.partnerLiveChip');
  assert.ok(at > 0);
  const chip = screen.slice(at - 300, at + 1200);
  assert.match(chip, /onPress=\{openPartnerFromChip\}/);
  assert.doesNotMatch(chip, /setStatusSheetOpen|vibe/);
  const open = screen.slice(screen.indexOf('const openPartnerFromChip'));
  assert.match(open.slice(0, 400), /setActiveTab\('drive'\)[\s\S]*setPartnerSheetOpen\(true\)/);
});

test('the driver sheet says how they are and how far', () => {
  const { driverStatusLine } = fresh('frontend/src/utils/partnerRoute.ts');
  assert.equal(driverStatusLine('live', null, '1.2 km'), 'Live · 1.2 km away');
  assert.equal(driverStatusLine('stale', 'last seen 40s ago', '1.2 km'), 'Last seen 40s ago · 1.2 km away');
  assert.equal(driverStatusLine('offline', 'last seen 4m ago', '1.2 km'), 'Offline · last seen 4m ago');
  assert.equal(driverStatusLine('none', null, null), 'Waiting for their location');
});
