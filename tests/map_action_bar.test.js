// Parallel Drive — Map Action Bar + Vibes Sheet Contracts (PR #32)
// ==================================================================
// WHY these contracts exist: the map used to carry three separate
// control clusters — a tap-to-cycle style pill, DriveMap's dual
// floating toolbar (external maps + recenter) and a top-center
// partner action bar — and the vibes "More" menu was a plain fade
// modal. PR #32 collapses the map controls into ONE vertical pill
// (layers + recenter) whose panel holds the style thumbnails, the
// partner actions and a small external-maps row, and turns the
// vibes menu into an animated bottom sheet. These tests pin: the
// old clusters are gone (no duplicate entry points), the panel
// animation/close behaviour, partner-row gating, external-maps
// reachability, navigation-mode hiding, the destination preview
// keeping its controls, and the sheet's in/out animation with the
// exact same send behaviour behind it.
//
// Source-contract tests, matching the repo's existing style.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8').replace(/\r\n/g, '\n');

const screen = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
const destination = readSrc('frontend/src/screens/DestinationScreen.tsx');
const map = readSrc('frontend/src/components/DriveMap.tsx');
const bar = readSrc('frontend/src/components/MapActionBar.tsx');
const vibe = readSrc('frontend/src/components/VibeBar.tsx');
const icons = readSrc('frontend/src/components/iconRegistry.ts');

const count = (haystack, needle) => haystack.split(needle).length - 1;

describe('Map Action Bar + Vibes Sheet Contracts (PR #32)', () => {
  test('1. One vertical pill, exactly two round buttons: layers + recenter', () => {
    assert.equal(count(bar, 'styles.barBtn'), 2, 'exactly two bar buttons render');
    assert.ok(bar.includes('<AppIcon name="layers"'), 'layers button');
    assert.ok(bar.includes('<AppIcon name="recenter"'), 'recenter button');
    assert.ok(bar.includes('accessibilityLabel="Recenter map bounds"'), 'recenter label preserved');
    assert.ok(bar.includes('accessibilityState={{ expanded: panelOpen }}'), 'layers exposes expanded state');
    assert.ok(bar.includes('Map options. Current style ${activeLabel}.'), 'layers label names current style');
    assert.ok(icons.includes("'layers': {"), 'layers icon is registered');
  });

  test('2. Old clusters annihilated: style pill, dual toolbar, partner bar', () => {
    for (const gone of ['mapStylePill', 'partnerActionBar', 'cycleMapStyle', 'partnerBarOpen']) {
      assert.ok(!screen.includes(gone), `${gone} is gone from the drive screen`);
    }
    for (const gone of ['mapFloatingToolbar', 'mapToolBtn', 'mapToolDivider']) {
      assert.ok(!map.includes(gone), `${gone} is gone from DriveMap`);
    }
    // Navigation-mode recenter stays exactly as it was.
    assert.ok(map.includes('styles.navRecenterFloatingBtn'), 'nav recenter button kept');
    assert.ok(map.includes('accessibilityLabel="Recenter navigation heading"'), 'nav recenter label kept');
    assert.ok(map.includes('onPress={handleRecenter}'), 'nav recenter still recenters');
  });

  test('3. Panel springs/fades in beside the bar and animates out before unmount', () => {
    assert.ok(bar.includes('Animated.spring(progress, {'), 'panel entry is a spring');
    assert.ok(bar.includes('useNativeDriver: true'), 'panel animation on the native driver');
    assert.ok(bar.includes('outputRange: [14, 0]'), 'slight translateX on entry');
    assert.ok(bar.includes('opacity: panelOpacity'), 'panel fades with the spring');
    assert.ok(bar.includes('right: 74'), 'panel sits beside the bar');
    // Mounted through the closing animation, unmounted when it lands.
    assert.ok(bar.includes('const [panelMounted, setPanelMounted] = useState(panelOpen);'));
    assert.ok(bar.includes('if (finished) setPanelMounted(false);'), 'unmount after close animation');
    assert.ok(bar.includes('accessibilityLabel="Close map options"'), 'tap-outside backdrop closes');
    assert.ok(bar.includes('onPanelOpenChange(!panelOpen)'), 'layers again toggles closed');
  });

  test('4. Style thumbnails: 2x2, gradient, selected ring + tint, persisted pick', () => {
    for (const label of ['Dark', 'Light', 'Mono', 'Bright']) {
      assert.ok(bar.includes(`label: '${label}'`), `${label} thumbnail exists`);
    }
    assert.ok(bar.includes('<LinearGradient'), 'gradient thumbnails');
    assert.ok(bar.includes('borderColor: selected ? colors.cobalt : colors.line'), 'selected = blue border');
    assert.ok(bar.includes('thumbSelectedTint'), 'selected = tint overlay');
    assert.ok(bar.includes('accessibilityState={{ selected }}'), 'selected state exposed');
    // Picking a style keeps the panel open (compare against live map).
    assert.ok(
      bar.includes('onPress={() => onSelectMapStyle(option.id)}'),
      'style pick does not close the panel'
    );
    // Persistence unchanged: same storage key the old pill used.
    assert.ok(bar.includes("export const MAP_STYLE_STORAGE_KEY = 'pd.mapStyle.v1';"));
    assert.ok(bar.includes('AsyncStorage.setItem(MAP_STYLE_STORAGE_KEY, id)'), 'pick persists');
    assert.ok(bar.includes('AsyncStorage.getItem(MAP_STYLE_STORAGE_KEY)'), 'pick restores');
  });

  test('5. Partner rows: only when location known, amber/teal, existing handlers', () => {
    assert.ok(
      bar.includes('const showPartnerRows = partnerLocationKnown && !!onNavigateToPartner && !!onTheirRoute;'),
      'partner rows gated on a known partner location'
    );
    assert.ok(bar.includes("'rgba(245, 158, 11,"), 'navigate row is amber');
    assert.ok(bar.includes("'rgba(45, 212, 167,"), 'their-route row is teal');
    assert.ok(bar.includes("`Navigate to ${partnerName || 'partner'}`"), 'navigate row copy');
    assert.ok(bar.includes("'Exit meet mode'"), 'active meet row toggles off (PR #33)');
    assert.ok(bar.includes('Their route'), 'their-route row copy');
    // Wired to the existing handlers — meet/their-route logic untouched.
    assert.ok(screen.includes('onNavigateToPartner={handleShowMeetRoute}'));
    assert.ok(screen.includes('onTheirRoute={handleShowPartnerRoute}'));
    assert.ok(screen.includes('partnerMapMode={partnerMapMode}'));
    // Picking a partner action closes the panel (handlers close it),
    // except the no-destination explanation, which keeps it open
    // exactly like the old bar did.
    const theirs = screen.slice(screen.indexOf('const handleShowPartnerRoute'));
    assert.ok(
      theirs.indexOf('No Destination Yet') < theirs.indexOf('setMapPanelOpen(false)'),
      'no-destination notify returns before closing'
    );
  });

  test('6. One entry path: puck tap and partner card tap open the same panel', () => {
    assert.ok(map.includes('onPress={onPartnerPress}'), 'puck tap wired');
    assert.ok(screen.includes('onPartnerPress={handlePartnerPress}'), 'puck opens via screen handler');
    assert.ok(screen.includes('onPress={handlePartnerPress}'), 'partner card opens the same panel');
    assert.ok(screen.includes('setMapPanelOpen(true);'), 'handler opens the one panel (open-only, PR #33 L1)');
    assert.ok(screen.includes('mapPanelOpen={mapPanelOpen}'), 'panel state is controlled by the screen');
    assert.ok(screen.includes('No Partner Location Yet'), 'no-location explanation preserved');
  });

  test('7. External maps stays reachable as a small panel row, not a third button', () => {
    // PR #34: visible copy shortened to fit the compact panel; the
    // accessibility label below still says the full thing.
    assert.ok(bar.includes('External maps'), 'external row copy');
    assert.ok(
      bar.includes('accessibilityLabel="Open turn-by-turn navigation in external maps"'),
      'external row label'
    );
    const row = bar.slice(bar.indexOf('onOpenExternalMaps && ('));
    assert.ok(row.indexOf('closePanel();') < row.indexOf('onOpenExternalMaps();'), 'panel closes, then maps open');
    // Row hidden when there is no target to open (the old toolbar
    // button silently no-opped in that case).
    assert.ok(
      map.includes('onOpenExternalMaps={destination || partnerLocation ? openExternalMaps : null}'),
      'external row only with a target'
    );
    // The map-failure fallback keeps its own external button.
    assert.ok(map.includes('title="Open in Google Maps"'), 'fallback external button kept');
    // PR #33: URL built by externalMapsUrl (rounded partner, waypoint).
    const partnerUtil = readSrc('frontend/src/utils/partnerRoute.ts');
    assert.ok(partnerUtil.includes('https://www.google.com/maps/dir/?api=1'), 'external URL builder');
    assert.ok(map.includes('externalMapsUrl({'), 'DriveMap uses the journey-aware builder');
  });

  test('8. Hidden in full-screen navigation; destination preview keeps controls', () => {
    assert.ok(map.includes('{!isNavigating && (\n          <MapActionBar'), 'bar is overview-only');
    assert.ok(
      screen.includes('if (isNavigating && !navMinimized) setMapPanelOpen(false);'),
      'entering full-screen nav closes the panel'
    );
    // DestinationScreen depended on the old DriveMap toolbar for
    // recenter/external; it now gets the same action bar + hook.
    assert.ok(destination.includes('useMapStyle(isDark)'), 'destination preview shares the style hook');
    assert.ok(destination.includes('onSelectMapStyle={selectMapStyle}'), 'destination preview can pick styles');
    assert.ok(destination.includes('mapStyleUrl={activeMapStyleUrl}'), 'destination preview applies the pick');
    // Uncontrolled panel fallback inside DriveMap for such screens.
    assert.ok(map.includes('const panelOpen = mapPanelOpen ?? internalPanelOpen;'));
  });

  test('9. Vibes More is a bottom sheet: backdrop fade, spring up, grab handle', () => {
    assert.ok(vibe.includes('animationType="none"'), 'sheet drives its own animation');
    assert.equal(count(vibe, 'animationType="fade"'), 1, 'only the custom-message modal still fades');
    assert.ok(vibe.includes('Animated.spring(sheetTranslateY, {'), 'sheet springs up');
    assert.ok(vibe.includes('transform: [{ translateY: sheetTranslateY }]'), 'sheet travel is translateY');
    assert.ok(vibe.includes('opacity: backdropOpacity'), 'backdrop fades');
    assert.ok(vibe.includes('styles.grabHandle'), 'grab handle');
    assert.ok(vibe.includes('justifyContent: \'flex-end\''), 'sheet anchors to the bottom');
    assert.ok(!vibe.includes('moreModalOpen'), 'old fade-modal state is gone');
  });

  test('10. Vibes tiles stagger in; every close path animates out before unmount', () => {
    assert.ok(vibe.includes('Animated.stagger(\n      30,'), 'tiles stagger ~30ms apart');
    assert.ok(vibe.includes('outputRange: [14, 0]'), 'tiles slide up as they fade');
    assert.ok(vibe.includes('onRequestClose={() => closeSheet()}'), 'Android back animates out');
    assert.ok(vibe.includes('accessibilityLabel="Close drive vibes"'), 'backdrop tap closes');
    assert.ok(vibe.includes('accessibilityLabel="Close vibe menu"'), 'close button preserved');
    assert.ok(vibe.includes('toValue: SHEET_OFFSCREEN_Y'), 'close slides the sheet away');
    assert.ok(vibe.includes('setSheetMounted(false);'), 'unmount only after the close animation');
    assert.ok(vibe.includes('if (initialExpanded) openSheet();'), 'preview entry still starts expanded');
  });

  test('11. Vibes behaviour preserved exactly: toggle, grid, send, message', () => {
    assert.ok(vibe.includes('Vibe Audio Feedback'), 'sound toggle kept');
    assert.ok(vibe.includes('onValueChange={handleToggleSounds}'), 'sound toggle wired');
    assert.ok(
      vibe.includes('const ALL_DRIVE_VIBES: VibeAction[] = [...DEFAULT_DRIVE_VIBES, ...MORE_DRIVE_VIBES];'),
      'same vibe set in the grid'
    );
    assert.ok(vibe.includes('broadcastVibe(channel, emoji, userName, undefined, appState.user?.id);'));
    assert.ok(vibe.includes('broadcastMessage(channel, text, userName, undefined, appState.user?.id);'));
    assert.ok(
      vibe.includes('onPress={() => closeSheet(() => setMsgModalOpen(true))}'),
      'custom message opens after the sheet slides away'
    );
    assert.ok(vibe.includes('accessibilityLabel="More vibes and options"'), 'More label preserved');
  });

  test('12. No new dependencies: React Native Animated only', () => {
    for (const src of [bar, vibe]) {
      assert.ok(!src.includes('react-native-reanimated'), 'no reanimated');
      assert.ok(!src.includes('@gorhom/bottom-sheet'), 'no bottom-sheet library');
    }
    assert.ok(bar.includes("from 'react-native';"), 'bar animates with RN Animated');
    assert.ok(vibe.includes('Animated,'), 'sheet animates with RN Animated');
  });
});
