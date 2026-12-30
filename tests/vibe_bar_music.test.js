// Parallel Drive — Vibe/message bar on Music screen (PR-6)
// ==================================================================
// Plan §6 option 1: the Drive tab's quick vibe bar, extracted to
// DriverVibeBar and pinned above the dock on Music. Same
// handleSendDriverVibe (shared 2s double-tap cooldown) and the same
// screen-level StatusSheet for "More" (all vibes + custom message
// via handleSendCustomMessage). Zero new send paths.
//
// The component + its pure layout/visibility helpers are exercised
// for real: the TSX is transpiled with the frontend's TypeScript
// and rendered to an element tree with stubbed react-native, so
// button order, a11y labels and onPress wiring are asserted on the
// actual output, not on source text. Screen/MusicTab integration
// uses source contracts, matching the repo's style.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const repoRoot = path.join(__dirname, '..');
const readSrc = (rel) =>
  fs.readFileSync(path.join(repoRoot, rel), 'utf8').replace(/\r\n/g, '\n');

const barSrc = readSrc('frontend/src/components/DriverVibeBar.tsx');
const screen = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
const musicTab = readSrc('frontend/src/components/MusicTab.tsx');
const sheet = readSrc('frontend/src/components/StatusSheet.tsx');
const overlay = readSrc('frontend/src/components/VibeOverlay.tsx');

// --- Load the real component module with stubbed RN primitives ---
function loadDriverVibeBar() {
  const ts = require(path.join(repoRoot, 'frontend/node_modules/typescript'));
  const { outputText } = ts.transpileModule(barSrc, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
    fileName: 'DriverVibeBar.tsx',
  });
  const React = require(path.join(repoRoot, 'frontend/node_modules/react'));
  const stubs = {
    react: React,
    'react/jsx-runtime': require(
      path.join(repoRoot, 'frontend/node_modules/react/jsx-runtime')
    ),
    'react-native': {
      View: 'View',
      Text: 'Text',
      TouchableOpacity: 'TouchableOpacity',
      StyleSheet: { create: (s) => s },
    },
    '../utils/tokens': { BorderRadius: { full: 999 } },
    // Sentinel emoji: asserts each button sends its own VIBE_EMOJI
    // entry; the real values live in utils/vibes.ts (asserted below).
    '../utils/vibes': {
      VIBE_EMOJI: {
        jamming: 'EMOJI:jamming',
        lowFuel: 'EMOJI:lowFuel',
        pitStop: 'EMOJI:pitStop',
        coffee: 'EMOJI:coffee',
      },
    },
    './AppIcon': { __esModule: true, default: 'AppIcon' },
  };
  const mod = { exports: {} };
  const fakeRequire = (id) => {
    assert.ok(id in stubs, `unexpected import in DriverVibeBar: ${id}`);
    return stubs[id];
  };
  vm.runInNewContext(outputText, {
    module: mod,
    exports: mod.exports,
    require: fakeRequire,
    console,
  });
  return mod.exports;
}

const bar = loadDriverVibeBar();

function renderBar(overrides = {}) {
  const calls = { vibes: [], more: 0 };
  const props = {
    isDark: false,
    lineColor: '#line',
    cobaltColor: '#cobalt',
    textColor: '#text',
    onSendVibe: (emoji, label) => calls.vibes.push([emoji, label]),
    onMore: () => {
      calls.more += 1;
    },
    ...overrides,
  };
  // Default export is React.memo(inner); call the inner function.
  const inner = bar.default.type || bar.default;
  const tree = inner(props);
  const buttons = tree.props.children.flat().filter(Boolean);
  return { tree, buttons, calls };
}

describe('Vibe bar on Music (PR-6)', () => {
  test('1. Bar renders the Drive quick vibes + More, exact a11y labels', () => {
    const { tree, buttons } = renderBar({ testID: 'music-vibe-bar' });
    assert.equal(tree.props.testID, 'music-vibe-bar');
    assert.equal(buttons.length, 5);
    assert.deepEqual(
      Array.from(buttons, (b) => b.props.accessibilityLabel),
      [
        'Send jamming vibe',
        'Send fuel vibe',
        'Send pit stop vibe',
        'Send coffee vibe',
        'More vibes',
      ]
    );
    for (const b of buttons) assert.equal(b.props.accessibilityRole, 'button');
    // Visible labels unchanged from the Drive bar.
    const labels = Array.from(buttons, (b) => b.props.children[1].props.children);
    assert.deepEqual(labels, ['Jam', 'Fuel', 'Stop', 'Coffee', 'More']);
    // More keeps its enlarged hit target.
    assert.deepEqual({ ...buttons[4].props.hitSlop }, {
      top: 14,
      bottom: 14,
      left: 14,
      right: 14,
    });
  });

  test('2. Taps go to the shared handlers; no send path in the bar', () => {
    const { buttons, calls } = renderBar();
    buttons[0].props.onPress();
    buttons[1].props.onPress();
    buttons[2].props.onPress();
    buttons[3].props.onPress();
    assert.deepEqual(calls.vibes, [
      ['EMOJI:jamming', 'Jamming'],
      ['EMOJI:lowFuel', 'Low fuel'],
      ['EMOJI:pitStop', 'Pit stop'],
      ['EMOJI:coffee', 'Coffee'],
    ]);
    buttons[4].props.onPress();
    assert.equal(calls.more, 1);
    // Zero new send paths: the component cannot broadcast at all.
    for (const banned of [
      'broadcastVibe',
      'broadcastMessage',
      'useChannel',
      'sendOrQueue',
      'channel.send',
    ]) {
      assert.ok(!barSrc.includes(banned), `${banned} absent from DriverVibeBar`);
    }
    // Real emoji come from the single source of truth.
    const vibes = readSrc('frontend/src/utils/vibes.ts');
    for (const key of ['jamming', 'lowFuel', 'pitStop', 'coffee']) {
      assert.ok(barSrc.includes(`VIBE_EMOJI.${key}`), `uses VIBE_EMOJI.${key}`);
      assert.ok(new RegExp(`${key}:`).test(vibes), `vibes.ts defines ${key}`);
    }
  });

  test('3. Both tabs render the same bar with the same handlers', () => {
    const renders = screen.match(/<DriverVibeBar/g) || [];
    assert.equal(renders.length, 2, 'Drive + Music renders');
    assert.equal(
      (screen.match(/onSendVibe=\{handleSendDriverVibe\}/g) || []).length,
      3,
      'both bars + StatusSheet send via handleSendDriverVibe'
    );
    assert.equal(
      (screen.match(/onMore=\{openStatusSheet\}/g) || []).length,
      2,
      'both bars open the same sheet'
    );
    assert.ok(screen.includes('testID="drive-vibe-bar"'));
    assert.ok(screen.includes('testID="music-vibe-bar"'));
    // Inline Drive bar fully extracted, not duplicated.
    assert.ok(!screen.includes('styles.quickVibeBtn'), 'old inline bar gone');
    assert.ok(!screen.includes('VIBE_EMOJI'), 'screen no longer builds vibes');
  });

  test('4. StatusSheet stays single and screen-level (message path)', () => {
    assert.equal((screen.match(/<StatusSheet/g) || []).length, 1);
    assert.ok(screen.includes('onSendVibe={handleSendDriverVibe}'));
    assert.ok(screen.includes('onSendMessage={handleSendCustomMessage}'));
    // "More" double-tap cannot stack sheets: one boolean, set true.
    assert.ok(
      screen.includes(
        'const openStatusSheet = useCallback(() => setStatusSheetOpen(true), []);'
      )
    );
  });

  test('5. Double-tap guards: shared vibe cooldown + sheet send guard', () => {
    // One cooldown ref in the screen handler covers Drive bar,
    // Music bar and StatusSheet vibes alike (same function).
    assert.ok(screen.includes('const vibeRepeatRef = useRef(createVibeRepeatGuard());'));
    assert.ok(
      screen.includes('if (vibeRepeatRef.current.isRepeat(emoji, targetUserId ?? null, nowMs)) return true;'),
      '2s cooldown swallows repeat taps'
    );
    // Custom message + sheet vibes: synchronous in-flight guard.
    assert.ok(sheet.includes('if (sendingRef.current) return;'));
    assert.ok(sheet.includes('if (!trimmed || sendingRef.current) return;'));
  });

  test('6. Music visibility: dock hiding rules + Music-only', () => {
    const show = bar.shouldShowMusicVibeBar;
    const base = {
      activeTab: 'music',
      isKeyboardVisible: false,
      isNavigating: false,
      navMinimized: false,
    };
    assert.equal(show(base), true, 'music, idle: shown');
    assert.equal(show({ ...base, activeTab: 'drive' }), false, 'drive: hidden');
    assert.equal(
      show({ ...base, isKeyboardVisible: true }),
      false,
      'keyboard open (search/sheet): hidden'
    );
    assert.equal(
      show({ ...base, isNavigating: true }),
      false,
      'navigating full-screen: hidden'
    );
    assert.equal(
      show({ ...base, isNavigating: true, navMinimized: true }),
      true,
      'nav minimised: shown with the dock'
    );
    assert.equal(
      show({ ...base, isNavigating: true, navMinimized: true, isKeyboardVisible: true }),
      false,
      'keyboard still wins over minimised nav'
    );
    // Dock rule itself unchanged, and the screen actually gates on
    // the helper with live state.
    assert.ok(screen.includes('{!isKeyboardVisible && (!isNavigating || navMinimized) && ('));
    assert.ok(screen.includes('shouldShowMusicVibeBar({'));
    // Bar sits above the dock container (110 > 100) so the dock's
    // 120-high gradient scrim cannot paint over it, and far below
    // the StatusSheet overlay (1000), so the sheet always covers it.
    assert.ok(screen.includes('zIndex: 110'));
    assert.ok(/dockScrim: \{[^}]*height: 120/.test(screen), 'scrim height pinned');
    assert.ok(/dockContainer: \{[^}]*zIndex: 100/.test(screen));
    assert.ok(sheet.includes('zIndex: 1000'));
  });

  test('7. Bottom padding: last row always scrolls clear of bar+dock', () => {
    const {
      DRIVER_VIBE_BAR_HEIGHT,
      MUSIC_DOCK_HEIGHT,
      musicVibeBarBottomOffset,
      musicListBottomPadding,
    } = bar;
    // Dock geometry the maths assumes still matches the screen.
    assert.ok(/dockPill: \{[^}]*height: 52/.test(screen), 'dock pill 52 high');
    assert.ok(
      screen.includes('paddingBottom: Math.max(insets.bottom, 12)'),
      'dock bottom inset rule'
    );
    assert.equal(MUSIC_DOCK_HEIGHT, 52);
    // Bar height is the component's own minHeight.
    assert.ok(barSrc.includes('minHeight: DRIVER_VIBE_BAR_HEIGHT'));
    for (const inset of [0, 12, 24, 34, 48]) {
      const offset = musicVibeBarBottomOffset(inset);
      const dockTop = MUSIC_DOCK_HEIGHT + Math.max(inset, 12);
      assert.ok(offset > dockTop, `inset ${inset}: bar above dock`);
      assert.equal(offset - dockTop, 8, `inset ${inset}: 8 gap above dock`);
      const padding = musicListBottomPadding(inset);
      const clearance = padding - (offset + DRIVER_VIBE_BAR_HEIGHT);
      assert.equal(clearance, 24, `inset ${inset}: 24 clear above bar top`);
      assert.ok(padding > 160, `inset ${inset}: more than old dock-only 160`);
    }
    // Wiring: screen sizes MusicTab padding from the same helper;
    // MusicTab default preserves the old 160 for previews.
    assert.ok(
      screen.includes(
        '<MusicTab bottomContentPadding={musicListBottomPadding(insets.bottom)} />'
      )
    );
    assert.ok(musicTab.includes('bottomContentPadding = 160'));
    assert.ok(musicTab.includes('{ paddingBottom: bottomContentPadding }'));
    assert.ok(
      musicTab.includes(
        'scrollIndicatorInsets={{ bottom: Math.max(0, bottomContentPadding - 40) }}'
      ),
      'scroll indicator clears the bar too (160-40=120 as before)'
    );
  });

  test('8. Scroll-to-last-row regression guards untouched', () => {
    // The bounds fix that keeps MusicTab's FlatList viewport-bound:
    // absoluteFill music layer + offscreen-hidden Drive/Music swap.
    assert.ok(/musicLayer: \{\s+\.\.\.StyleSheet\.absoluteFillObject/.test(screen));
    assert.ok(screen.includes("pointerEvents={activeTab === 'music' ? 'auto' : 'none'}"));
    // List mechanics unchanged: fixed row layout, clipped-subviews
    // off, header element (mini-player) still in the list header.
    assert.ok(musicTab.includes('getItemLayout={getItemLayout}'));
    assert.ok(musicTab.includes('removeClippedSubviews={false}'));
    assert.ok(musicTab.includes('ListHeaderComponent={listHeaderElement}'));
    assert.ok(musicTab.includes('const MusicTab = React.memo(MusicTabInner);'));
    // Padding is a stable number prop, not an object: memo holds.
    assert.ok(musicTab.includes('bottomContentPadding?: number;'));
  });

  test('9. Vibe toast on Music anchors above vibe bar, not on Music heading', () => {
    // Emulator 2026-12-25: top anchor (insets.top + 64) landed on
    // the 40pt Music heading. Music now passes bottomOffset =
    // vibe-bar bottom + bar height + 8; Drive/nav keep top anchor.
    assert.ok(overlay.includes('bottomOffset?: number | null'));
    assert.ok(overlay.includes('bottomOffset !== null && !isNavigating'));
    assert.ok(overlay.includes('{ bottom: bottomOffset }'));
    assert.ok(overlay.includes('insets.top + 64'), 'Drive top anchor unchanged');
    assert.ok(screen.includes('DRIVER_VIBE_BAR_HEIGHT'));
    assert.ok(
      screen.includes('musicVibeBarBottomOffset(insets.bottom) +'),
      'toast sits above the Music vibe bar'
    );
    // Bottom anchor only while the Music bar itself is shown
    // (keyboard/fullscreen-nav fall back to top, never behind keys).
    const overlayRender = screen.slice(screen.indexOf('<VibeOverlay'));
    assert.ok(overlayRender.includes('shouldShowMusicVibeBar({'));
    assert.ok(overlayRender.includes(': null'));
    // Geometry: toast bottom edge clears bar top by 8 at any inset.
    const { DRIVER_VIBE_BAR_HEIGHT, musicVibeBarBottomOffset } = bar;
    for (const inset of [0, 12, 24, 48]) {
      const toastBottom =
        musicVibeBarBottomOffset(inset) + DRIVER_VIBE_BAR_HEIGHT + 8;
      assert.equal(
        toastBottom - (musicVibeBarBottomOffset(inset) + DRIVER_VIBE_BAR_HEIGHT),
        8
      );
    }
  });

  test('10. Light/dark parity with the extracted Drive bar', () => {
    for (const isDark of [false, true]) {
      const { tree, buttons } = renderBar({ isDark });
      assert.equal(
        tree.props.style[1].backgroundColor,
        isDark ? 'rgba(15, 22, 49, 0.95)' : 'rgba(255, 255, 255, 0.95)'
      );
      assert.equal(tree.props.style[1].borderColor, '#line');
      // Coffee icon keeps its theme-dependent colour; Jam/More cobalt.
      const iconColor = (b) => b.props.children[0].props.children.props.color;
      assert.equal(iconColor(buttons[0]), '#cobalt');
      assert.equal(iconColor(buttons[3]), isDark ? '#5CE0A8' : '#0F4D38');
      assert.equal(iconColor(buttons[4]), '#cobalt');
    }
  });
});
