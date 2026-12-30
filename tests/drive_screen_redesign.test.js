// Parallel Drive — Drive Screen Redesign Contracts (PR #39)
// ============================================================
// User-approved mockup (2026-12-14): taller map, routes selected by
// tapping the line/time label on the map (route pills + SELECT
// ROUTE + floating chips deleted), destination card with
// time/arrival/via, sage-wash transparent buttons with white text
// (buttons ONLY — theme untouched), partner card with gap/arrival
// and Navigate/Their-route buttons, music mini-player with
// prev/play/next. Pins layout order, data honesty (no invented
// gap/traffic), selection semantics untouched, perf isolation.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const readSrc = (rel) =>
  fs.readFileSync(path.join(repoRoot, rel), 'utf8').replace(/\r\n/g, '\n');

const screen = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
const map = readSrc('frontend/src/components/DriveMap.tsx');
const service = readSrc('frontend/src/services/driveNotificationService.ts');

const {
  formatRouteDuration,
  routeBadgeLabel,
  formatArrivalTime,
  viaRoad,
  destinationSubtitle,
  partnerSubtitle,
  SAGE_WASH_BUTTON,
  GHOST_BUTTON,
} = require('../frontend/src/utils/driveScreenFormat.ts');

describe('driveScreenFormat (pure)', () => {
  test('duration formatting', () => {
    assert.equal(formatRouteDuration(38 * 60), '38 min');
    assert.equal(formatRouteDuration(65 * 60), '1 h 5 min');
    assert.equal(formatRouteDuration(120 * 60), '2 h');
    assert.equal(formatRouteDuration(20), '1 min');
  });

  test('badge: selected carries distance, alternate time-only', () => {
    const route = { durationSeconds: 38 * 60, distanceMeters: 15800 };
    assert.equal(routeBadgeLabel(route, true), '38 min · 15.8 km');
    assert.equal(routeBadgeLabel(route, false), '38 min');
  });

  test('arrival = now + duration', () => {
    const now = new Date(2026, 11, 14, 22, 50, 0).getTime();
    assert.equal(formatArrivalTime(now, 38 * 60), '11:28 PM');
    assert.equal(formatArrivalTime(now, 80 * 60), '12:10 AM');
  });

  test('via-road only from real Via summaries', () => {
    assert.equal(viaRoad({ summary: 'Via Mumbai–Pune Hwy' }), 'Mumbai–Pune Hwy');
    assert.equal(viaRoad({ summary: 'Fastest' }), null);
    assert.equal(viaRoad({ summary: 'Alt 1' }), null);
    assert.equal(viaRoad(null), null);
  });

  test('destination subtitle segments drop honestly', () => {
    const now = new Date(2026, 11, 14, 22, 50, 0).getTime();
    assert.equal(
      destinationSubtitle({
        route: { durationSeconds: 2280, distanceMeters: 15800, summary: 'Via Mumbai–Pune Hwy' },
        nowMs: now,
      }),
      '38 min · arrive 11:28 PM · via Mumbai–Pune Hwy'
    );
    assert.equal(destinationSubtitle({ route: null, nowMs: now }), 'Route unavailable');
    assert.equal(
      destinationSubtitle({ route: null, nowMs: now, updating: true }),
      'Updating route…'
    );
  });

  test('partner subtitle: gap only with real durations', () => {
    const now = new Date(2026, 11, 14, 22, 50, 0).getTime();
    assert.equal(
      partnerSubtitle({
        distanceMeters: 1200,
        partnerDurationSeconds: 44 * 60,
        myDurationSeconds: 38 * 60,
        nowMs: now,
      }),
      '1.2 km away · arrives 11:34 PM · +6 min'
    );
    // No partner route yet: distance only, never a guessed gap.
    assert.equal(
      partnerSubtitle({
        distanceMeters: 1200,
        partnerDurationSeconds: null,
        myDurationSeconds: 38 * 60,
        nowMs: now,
      }),
      '1.2 km away'
    );
    assert.equal(
      partnerSubtitle({
        distanceMeters: 10,
        partnerDurationSeconds: null,
        myDurationSeconds: null,
        nowMs: now,
      }),
      'Together · <25 m'
    );
  });

  test('approved T3 button treatment, white text', () => {
    assert.equal(SAGE_WASH_BUTTON.backgroundColor, 'rgba(154,167,155,0.22)');
    assert.equal(SAGE_WASH_BUTTON.borderColor, 'rgba(154,167,155,0.3)');
    assert.equal(SAGE_WASH_BUTTON.color, '#FFFFFF');
    assert.equal(GHOST_BUTTON.backgroundColor, 'rgba(255,255,255,0.04)');
    assert.equal(GHOST_BUTTON.color, '#FFFFFF');
  });
});

describe('Drive screen layout (PR #39)', () => {
  test('map ~60% taller (260 -> 416)', () => {
    assert.ok(/height: driveMapHeight\(windowHeight\)/.test(screen) && /Math\.min\(416, /.test(readSrc('frontend/src/utils/driveScreenFormat.ts')));
  });

  test('route pills, SELECT ROUTE and floating chips deleted', () => {
    assert.ok(!screen.includes('SELECT ROUTE'));
    assert.ok(!screen.includes('multiRoutePill'));
    assert.ok(!map.includes('floatingRouteChip'));
    assert.ok(!map.includes('Floating Route Selection Chips'));
  });

  test('order: destination -> partner -> music -> vibes', () => {
    const dest = screen.indexOf('Destination card + Start Navigation');
    const partner = screen.indexOf('Partner card (PR #39');
    const music = screen.indexOf('Music mini-player (PR #39)');
    const vibes = screen.indexOf('Quick vibes bar (PR-6'); // extracted DriverVibeBar, same slot
    assert.ok(dest > 0 && dest < partner && partner < music && music < vibes);
  });

  test('sage wash on Start + Navigate-to-partner, ghost on Their route', () => {
    assert.ok(screen.includes('styles.sageWashBtn'));
    // PR #41: themed variants — dark keeps approved white text,
    // light gets ink text (white on white card was unreadable).
    assert.ok(screen.includes('sageWashButton(isDark)'));
    assert.ok(screen.includes('ghostButton(isDark)'));
    assert.ok(screen.includes('sageBtn.backgroundColor'));
    assert.ok(screen.includes('ghostBtn.backgroundColor'));
  });

  test('partner card buttons use existing meet/theirs handlers', () => {
    assert.ok(screen.includes('onPress={handleShowMeetRoute}'));
    assert.ok(screen.includes('onPress={handleShowPartnerRoute}'));
    assert.ok(screen.includes('partnerSlotMinHeight'), 'waiting state same slot');
  });

  test('mini-player: memoised, artwork, prev/play/next via transport', () => {
    assert.ok(screen.includes('React.memo(function DriveMusicMiniPlayer'));
    assert.ok(screen.includes("invokeDriveTransport('previous')"));
    assert.ok(screen.includes("invokeDriveTransport('next')"));
    assert.ok(service.includes('export function invokeDriveTransport'));
    assert.ok(screen.includes('accessibilityLabel="Previous track"'));
    assert.ok(screen.includes('accessibilityLabel="Next track"'));
  });
});

describe('Map route selection (PR #39)', () => {
  test('time labels, fat hit line, accessible selected state', () => {
    assert.ok(map.includes('routeBadgeLabel(route, isSelected)'));
    assert.ok(map.includes("'line-width': 44"));
    assert.ok(map.includes('accessibilityState={{ selected: isSelected }}'));
    assert.ok(!map.includes('kmLabel'));
  });

  test('selection semantics unchanged: same onSelectRoute path', () => {
    assert.ok(screen.includes('onSelectRoute={handleSelectRoute}'));
    assert.ok(screen.includes('broadcastRouteProposal'));
  });
});
