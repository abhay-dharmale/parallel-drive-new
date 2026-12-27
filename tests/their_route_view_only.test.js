// Parallel Drive — Their-route view-only (hardening plan §5, PR-5)
// =================================================================
// Decision: view-only. Looking at the partner's route must never
// switch onto it in one tap. Mode × control matrix over the pure
// policy (utils/partnerRoute.partnerModeControls) the screen
// consumes, plus source contracts for the wiring with no pure seam.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8').replace(/\r\n/g, '\n');

const {
  partnerModeControls,
  theirsChipText,
  theirsViewBannerText,
  theirsViewOnlyToast,
} = require('../frontend/src/utils/partnerRoute.ts');

describe('mode × control matrix (plan §5)', () => {
  // [mode, isNavigating, expected]
  const matrix = [
    ['none', false, {
      viewOnly: false, alternativesVisible: true, startButton: 'start',
      routeTap: 'select', meetActionable: true, exitRestoresDirect: false,
    }],
    ['none', true, {
      viewOnly: false, alternativesVisible: true, startButton: 'expand',
      routeTap: 'select', meetActionable: true, exitRestoresDirect: false,
    }],
    // Theirs: the view-only row. Start cannot start — it exits the
    // view first; alternatives hidden; route taps toast, not select;
    // meet stays actionable; exit restores the direct controls.
    ['theirs', false, {
      viewOnly: true, alternativesVisible: false,
      startButton: 'exit-view-to-start', routeTap: 'view-only-toast',
      meetActionable: true, exitRestoresDirect: true,
    }],
    // Already guiding my own route while viewing theirs: expand
    // stays live (guidance is mine, viewing never interrupts it),
    // but selection stays view-only.
    ['theirs', true, {
      viewOnly: true, alternativesVisible: false, startButton: 'expand',
      routeTap: 'view-only-toast', meetActionable: true,
      exitRestoresDirect: true,
    }],
    // Meet remains the actionable mode in both nav states.
    ['meet', false, {
      viewOnly: false, alternativesVisible: false, startButton: 'start',
      routeTap: 'ignore', meetActionable: true, exitRestoresDirect: true,
    }],
    ['meet', true, {
      viewOnly: false, alternativesVisible: false, startButton: 'expand',
      routeTap: 'ignore', meetActionable: true, exitRestoresDirect: true,
    }],
  ];
  for (const [mode, isNavigating, expected] of matrix) {
    test(`${mode} × navigating=${isNavigating}`, () => {
      assert.deepEqual(partnerModeControls(mode, isNavigating), expected);
    });
  }
  test('default isNavigating=false', () => {
    assert.equal(partnerModeControls('theirs').startButton, 'exit-view-to-start');
  });
});

describe('viewing label copy', () => {
  test('chip says Viewing in every state', () => {
    const base = {
      partnerName: 'Driver', durationSeconds: 720, distanceMeters: 5100,
      tagCurrent: true, lastSeenLabel: null,
    };
    assert.equal(
      theirsChipText({ ...base, status: 'ready' }),
      "Viewing Driver's route · 12 min · 5.1 km"
    );
    assert.match(theirsChipText({ ...base, status: 'loading', tagCurrent: false }),
      /^Viewing Driver's route/);
    assert.match(theirsChipText({ ...base, status: 'error' }),
      /^Viewing Driver's route unavailable — tap to retry$/);
    assert.match(
      theirsChipText({ ...base, status: 'stale', lastSeenLabel: 'last seen 2 min ago' }),
      /^Viewing Driver's route · last seen 2 min ago — paused$/
    );
  });
  test('banner + toast name the partner and the way out', () => {
    assert.equal(
      theirsViewBannerText('Driver'),
      "Viewing Driver's route — view only. Your route hasn't changed."
    );
    const toast = theirsViewOnlyToast('Driver');
    assert.equal(toast.title, "Viewing Driver's route");
    assert.match(toast.message, /exit the view to choose or start your own/);
  });
});

describe('screen wiring (source contracts)', () => {
  const screen = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
  const driveMap = readSrc('frontend/src/components/DriveMap.tsx');

  test('screen derives controls from the one policy', () => {
    assert.ok(screen.includes(
      'const modeControls = partnerModeControls(partnerMapMode, isNavigating);'
    ));
  });
  test('alternatives hidden outside direct mode (verified, plan §5)', () => {
    assert.ok(screen.includes('modeControls.alternativesVisible && myRouteTagCurrent'));
    // DriveMap only renders alternative lines/badges when given them.
    assert.ok(driveMap.includes('alternativeRoutes && alternativeRoutes.length > 1'));
  });
  test('Start relabels to exit-view in theirs and exits, not starts', () => {
    assert.ok(screen.includes("'Exit view to start yours'"));
    assert.ok(screen.includes(
      "modeControls.startButton === 'exit-view-to-start') {\n                          exitPartnerMode();"
    ));
  });
  test('startNavigation itself refuses in theirs (nav-invite path too)', () => {
    const start = screen.indexOf('const startNavigation = useCallback');
    const guard = screen.indexOf("if (partnerMapMode === 'theirs')", start);
    const begins = screen.indexOf('setIsNavigating(true)', start);
    assert.ok(guard > start && guard < begins, 'guard precedes navigation start');
  });
  test('route taps inert with toast in theirs (alternatives + partner line)', () => {
    assert.ok(screen.includes('theirs-route-tap-'));
    assert.ok(screen.includes('theirs-line-tap-'));
    assert.ok(screen.includes('onPartnerRoutePress={handlePartnerRoutePress}'));
    assert.ok(driveMap.includes('id="partner-route-hit"'));
    assert.ok(driveMap.includes('onPress={onPartnerRoutePress}'));
    // Selection/proposal broadcast stays behind the mode guard.
    const select = screen.indexOf('const handleSelectRoute = useCallback');
    const guard = screen.indexOf("if (partnerMapMode === 'theirs')", select);
    const broadcast = screen.indexOf('broadcastRouteProposal(', select);
    assert.ok(guard > select && guard < broadcast);
  });
  test('banner renders in theirs view', () => {
    assert.ok(screen.includes('modeControls.viewOnly &&'));
    assert.ok(screen.includes('theirsViewBannerText(activePartnerName)'));
  });
  test('meet remains actionable from theirs', () => {
    const meet = screen.indexOf('const handleShowMeetRoute = useCallback');
    const body = screen.slice(meet, meet + 2000);
    // Only already-meet toggles off; from theirs it enters meet.
    assert.ok(body.includes("if (partnerMapMode === 'meet')"));
    assert.ok(body.includes("setPartnerMapMode('meet')"));
    assert.ok(!body.includes("partnerMapMode === 'theirs'"));
  });
  test('exit restores direct controls (mode back to none)', () => {
    const exit = screen.indexOf('const exitPartnerMode = useCallback');
    assert.ok(screen.slice(exit, exit + 600).includes("setPartnerMapMode('none')"));
    // Chip ✕, partner-card Hide route and back all route to exit.
    assert.ok(screen.includes("partnerMapMode === 'theirs' ? 'Hide route' : 'Their route'"));
  });
});
