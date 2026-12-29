// Parallel Drive — Theme Panel + Vibes Sheet UX (PR #34)
// ==================================================================
// WHY these contracts exist (device video, 2026-12-13):
// 1) The layers/theme panel rendered as a tall one-column stack of
//    huge style cards covering the map, fourth style cut off.
//    Root cause: panel 216 wide, padding 10, border 1 => 194 of
//    content width, but two 94-wide thumbnails + 8 gap need 196,
//    so flexWrap wrapped every thumbnail onto its own row.
// 2) The vibes sheet (StatusSheet) waited 700ms after a send
//    showing a subtitle confirmation, then vanished instantly —
//    no slide-down — and repeat taps broadcast repeatedly. Send
//    failure was invisible: broadcastVibe/broadcastMessage
//    discarded channel.send()'s promise.
//
// PR #38 (Design A1) deleted that panel entirely: layers tap now
// cycles the style with a toast. Tests 1-4 pin the A1 bar, the
// partner sheet, and the drive-screen icon refresh. The rest pin
// the immediate slide-down close, failure
// reopen/toast with the custom text preserved, and double-tap
// protection. Source-contract tests, matching the repo's style;
// layout numbers are parsed from the source and recomputed here
// so a future size tweak that breaks the fit fails loudly.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8').replace(/\r\n/g, '\n');

const bar = readSrc('frontend/src/components/MapActionBar.tsx');
const sheet = readSrc('frontend/src/components/StatusSheet.tsx');
const vibeBar = readSrc('frontend/src/components/VibeBar.tsx');
const screen = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
const destination = readSrc('frontend/src/screens/DestinationScreen.tsx');
const ctx = readSrc('frontend/src/context/AppContext.tsx');

const numConst = (src, name) => {
  const m = src.match(new RegExp(`export const ${name} = ([0-9.]+);`));
  assert.ok(m, `${name} constant exists`);
  return Number(m[1]);
};

describe('Theme Panel + Vibes Sheet UX (PR #34)', () => {
  test('1. Design A1 bar: three 44dp buttons, panel deleted, toast + veil', () => {
    for (const gone of ['styleThumb', 'MAP_PANEL_WIDTH', 'mapPanelWidthForWindow', 'flexWrap:']) {
      assert.ok(!bar.includes(gone), `${gone} gone with the panel`);
    }
    assert.ok(bar.includes('width: 44,\n    height: 44,'), '44dp touch targets');
    assert.ok(bar.includes('setToastLabel(mapStyleLabel(nextId))'), 'toast names cycled style');
    const map = readSrc('frontend/src/components/DriveMap.tsx');
    assert.ok(map.includes('styleVeil'), 'cross-fade veil on style change');
    // Bar fits both maps: 3 buttons + dividers + padding.
    const barH = 3 * 44 + 2 * (1 + 4) + 8;
    assert.ok(barH + 14 <= 220, `bar (${barH}) fits the 220 destination preview`);
    assert.ok(destination.includes('height: 220'), 'destination preview height pinned');
    assert.ok(/embeddedMapContainer: \{\s+height: 416/.test(screen), 'drive map 416 (PR #39)');
  });

  test('2. Cycle order + persistence (pd.mapStyle.v1 unchanged)', () => {
    const ids = [...bar.matchAll(/\{ id: '(\w+)', label:/g)].map((m) => m[1]);
    assert.deepEqual(ids, ['dark', 'liberty', 'positron', 'bright']);
    assert.ok(bar.includes("export const MAP_STYLE_STORAGE_KEY = 'pd.mapStyle.v1';"));
    assert.ok(bar.includes('AsyncStorage.setItem(MAP_STYLE_STORAGE_KEY, id)'));
    assert.ok(screen.includes('onCycleMapStyle={cycleMapStyle}'));
    assert.ok(destination.includes('onCycleMapStyle={cycleMapStyle}'));
  });

  test('3. Partner sheet: spring entry, grab handle, close paths', () => {
    assert.ok(bar.includes('PartnerActionSheet'));
    assert.ok(bar.includes('Animated.spring(progress, {'), 'sheet springs in');
    assert.ok(bar.includes('useNativeDriver: true'), 'native driver');
    assert.ok(bar.includes('styles.grabHandle'), 'grab handle');
    assert.ok(bar.includes('accessibilityLabel="Close partner options"'));
    assert.ok(screen.includes('setPartnerSheetOpen(true);'), 'puck/card open the sheet');
  });

  test('4. Icon refresh: no emoji/glyph icons on the drive screen', () => {
    for (const gone of ['🔊', '🔇', '🍃', '`✓ ${', 'Tap to expand ↗']) {
      assert.ok(!screen.includes(gone), `${gone} replaced by a pack icon`);
    }
    assert.ok(screen.includes("name={navVoiceEnabled ? 'volume' : 'mute'}"), 'voice toggle icon');
    assert.ok(screen.includes('<AppIcon name="leaf"'), 'eco leaf icon');
    assert.ok(screen.includes('<AppIcon name="swap"'), 'change-destination icon');
    assert.ok(screen.includes('<AppIcon name="partner" size={20}'), 'waiting banner partner icon');
    const icons = readSrc('frontend/src/components/iconRegistry.ts');
    assert.ok(icons.includes("'leaf': {") && icons.includes("'swap': {"), 'new icons registered');
    const appIcon = readSrc('frontend/src/components/AppIcon.tsx');
    assert.ok(appIcon.includes('processedSvgCache'), 'perf: processed-SVG cache');
    assert.ok(appIcon.includes('export default memo(AppIcon);'), 'perf: memoised icon');
  });

  test('5. Vibes sheet closes immediately on vibe tap, sliding down', () => {
    assert.ok(!sheet.includes('setTimeout'), 'no 700ms delayed close');
    assert.ok(!sheet.includes('sentToast'), 'no subtitle confirmation state');
    const handler = sheet.slice(
      sheet.indexOf('const handleSelectStatus'),
      sheet.indexOf('// Handle sending custom text message')
    );
    assert.ok(
      handler.indexOf('onClose();') < handler.indexOf('await sendPromise'),
      'sheet starts closing before the send is awaited'
    );
    // Slide-down: translateY exit, backdrop fade, unmount after it lands.
    assert.ok(sheet.includes('transform: [{ translateY: sheetTranslateY }]'), 'sheet travels on Y');
    assert.ok(sheet.includes('Animated.spring(sheetTranslateY, {'), 'springs up on open');
    assert.ok(sheet.includes('easing: Easing.in(Easing.cubic)'), 'smooth slide-down easing');
    assert.ok(sheet.includes('sheetHeightRef.current + insets.bottom + 24'), 'exits by its own height');
    assert.ok(sheet.includes('if (finished && isMountedRef.current) setRendered(false);'),
      'unmounts only after the slide-down lands');
    assert.ok(sheet.includes('if (!rendered) return <></>;'), 'rendered through the exit');
    assert.ok(
      sheet.includes("pointerEvents={visible ? 'box-none' : 'none'}"),
      'no tile taps mid-exit'
    );
    // Every manual close path uses the same animated exit.
    assert.ok(sheet.includes('hardwareBackPress'), 'Android back closes (animated)');
    assert.ok(sheet.includes('accessibilityLabel="Close vibe sheet"'), 'backdrop tap closes');
    assert.ok(sheet.includes('accessibilityLabel="Close status sheet"'), 'close button preserved');
  });

  test('6. Custom note: immediate close, text clears only after an accepted send', () => {
    const handler = sheet.slice(sheet.indexOf('const handleSendCustomMessage'));
    assert.ok(
      handler.indexOf('onClose();') < handler.indexOf('await sendPromise'),
      'sheet starts closing before the note send is awaited'
    );
    const okBranch = handler.indexOf('if (ok) {');
    const clear = handler.indexOf("setCustomText('');");
    assert.ok(okBranch !== -1 && clear > okBranch, 'text clears only in the success branch');
    // Draft preservation: opening the sheet must not wipe the text,
    // or a failure reopen would lose the note.
    const openEffect = sheet.slice(sheet.indexOf('if (visible) {'), sheet.indexOf('} else {'));
    assert.ok(!openEffect.includes('setCustomText'), 'open/reopen never resets the draft');
  });

  test('7. Failure reopens the sheet with an error toast (vibe and note)', () => {
    assert.ok(sheet.includes('onReopen?: () => void;'), 'reopen callback in props');
    assert.ok(
      screen.includes('onReopen={() => setStatusSheetOpen(true)}'),
      'drive screen wires reopen'
    );
    assert.ok(sheet.includes('useNotification'), 'existing toast system');
    assert.ok(sheet.includes('title: "Couldn\'t send"'), 'error toast title');
    assert.ok(sheet.includes("notifySendFailed('vibe')"), 'vibe failure toasts');
    assert.ok(sheet.includes("notifySendFailed('note')"), 'note failure toasts');
    assert.equal(
      sheet.split('onReopen?.();').length - 1,
      2,
      'both failure paths reopen the sheet'
    );
    // Failure is detectable at all only because the broadcast
    // helpers now return channel.send()'s promise.
    assert.ok(ctx.includes('export type BroadcastSendResult'), 'send result type exported');
    assert.ok(ctx.includes('sendOrQueue('), 'both helpers route through send-or-queue (PR #40 offline queue)');
    assert.ok(sheet.includes("return result === 'ok';"), 'sheet checks the send result');
  });

  test('8. Double-tap protection: synchronous guard + disabled controls', () => {
    assert.ok(sheet.includes('if (sendingRef.current) return;'), 'vibe tap guard');
    assert.ok(
      sheet.includes('if (!trimmed || sendingRef.current) return;'),
      'note send guard (incl. return-key repeats)'
    );
    assert.ok(sheet.includes('disabled={sending}'), 'tiles disabled while sending');
    assert.ok(sheet.includes('editable={!sending}'), 'note input locked while sending');
    assert.ok(
      sheet.includes('const canSend = customText.trim().length > 0 && !sending;'),
      'send button disabled while sending'
    );
    // Guard is set before any await, so a second tap in the same
    // frame is ignored even before React re-renders.
    const handler = sheet.slice(sheet.indexOf('const handleSelectStatus'));
    assert.ok(
      handler.indexOf('sendingRef.current = true;') < handler.indexOf('await sendPromise'),
      'guard set synchronously on first tap'
    );
    assert.ok(handler.includes('sendingRef.current = false;'), 'guard released after the send');
  });

  test('9. Screen send semantics: boolean result, no false overlay, retryable cooldown', () => {
    const vibe = screen.slice(
      screen.indexOf('const handleSendDriverVibe'),
      screen.indexOf('// Custom text message send handler')
    );
    assert.ok(vibe.includes('Promise<boolean>'), 'vibe handler reports acceptance');
    assert.ok(
      vibe.indexOf('if (!channel) return false;') < vibe.indexOf('enqueueVibe({'),
      'no "You" overlay when there is no channel to send on'
    );
    assert.ok(vibe.includes("if (result !== 'ok')"), 'broadcast failure reported');
    assert.ok(
      (vibe.match(/vibeRepeatRef\.current\.failed\(/g) || []).length === 2,
      'failed send clears the cooldown so an immediate retry lands'
    );
    assert.ok(vibe.includes('return true;'), 'cooldown tap counts as accepted (sheet closes)');
    const msg = screen.slice(
      screen.indexOf('const handleSendCustomMessage'),
      screen.indexOf('// Quick Play/Pause')
    );
    assert.ok(msg.includes('Promise<boolean>'), 'message handler reports acceptance');
    assert.ok(
      msg.indexOf('if (!channel) return false;') < msg.indexOf('enqueueVibe({'),
      'no false overlay for notes either'
    );
    assert.ok(msg.includes("return result === 'ok';"), 'note failure reported');
  });

  test('10. VibeBar follows the same contract (guard, immediate close, reopen)', () => {
    assert.ok(
      vibeBar.includes('if (sendingRef.current || sheetClosingRef.current) return;'),
      'vibe guard (incl. taps during the slide-down)'
    );
    assert.ok(vibeBar.includes('disabled={sending}'), 'tiles disabled while sending');
    assert.ok(vibeBar.includes("notifySendFailed('vibe')"), 'vibe failure toasts');
    assert.ok(vibeBar.includes('if (wasSheetOpen) openSheet();'), 'sheet reopens on failure');
    assert.ok(vibeBar.includes('setMsgModalOpen(true);'), 'message modal reopens on failure');
    const msg = vibeBar.slice(vibeBar.indexOf('const handleSendMessage'));
    assert.ok(
      msg.indexOf('setMsgModalOpen(false);') < msg.indexOf('await sendPromise'),
      'message modal closes immediately'
    );
    assert.ok(
      msg.indexOf("setMessage('');") > msg.indexOf('if (ok) {'),
      'message text clears only on success'
    );
  });
});
