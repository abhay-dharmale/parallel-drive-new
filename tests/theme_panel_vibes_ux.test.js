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
// These tests pin the compact 2x2 panel arithmetic against both
// map containers, the immediate slide-down close, failure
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
  test('1. Panel grid cannot wrap: explicit rows of two flex cells, no flexWrap', () => {
    assert.ok(!bar.includes('flexWrap:'), 'no flexWrap style anywhere in the panel');
    assert.ok(
      bar.includes('[MAP_STYLE_OPTIONS.slice(0, 2), MAP_STYLE_OPTIONS.slice(2, 4)]'),
      'styles render as two explicit rows'
    );
    assert.ok(bar.includes('styleRow: {\n    flexDirection: \'row\','), 'each row is horizontal');
    const wrap = bar.slice(bar.indexOf('styleThumbWrap: {'));
    assert.ok(wrap.slice(0, 200).includes('flex: 1,'), 'thumbnail cells share the row width');
    assert.ok(!bar.includes('width: 216'), 'old oversized panel width is gone');
    assert.ok(!bar.includes('width: 94'), 'old hand-picked thumbnail width is gone');
  });

  test('2. Panel arithmetic: compact width, derived thumb width, fits both maps', () => {
    const panelW = numConst(bar, 'MAP_PANEL_WIDTH');
    const padding = numConst(bar, 'MAP_PANEL_PADDING');
    const border = numConst(bar, 'MAP_PANEL_BORDER');
    const gap = numConst(bar, 'MAP_PANEL_GAP');
    const thumbH = numConst(bar, 'MAP_THUMB_HEIGHT');
    const labelH = numConst(bar, 'MAP_THUMB_LABEL_HEIGHT');
    const partnerH = numConst(bar, 'MAP_PARTNER_ROW_HEIGHT');
    const externalH = numConst(bar, 'MAP_EXTERNAL_ROW_HEIGHT');

    assert.ok(panelW <= 176, `panel is compact (${panelW} <= 176, was 216)`);
    // The exact root-cause inequality, now satisfied with room:
    // content width must hold two thumbnails + gap.
    const contentW = panelW - 2 * border - 2 * padding;
    const thumbW = (contentW - gap) / 2;
    assert.ok(2 * thumbW + gap <= contentW, 'two thumbnails + gap fit the content width');
    assert.ok(thumbW >= 56 && thumbW <= 84, `small thumbnails (${thumbW}px)`);
    assert.ok(
      bar.includes(
        '(MAP_PANEL_WIDTH - 2 * MAP_PANEL_BORDER - 2 * MAP_PANEL_PADDING - MAP_PANEL_GAP) / 2'
      ),
      'thumbnail width is derived from the panel, never hand-picked'
    );

    // Height, recomputed from the same constants the styles use:
    // cell = 2px thumb border top/bottom + thumb + label.
    const cellH = 4 + thumbH + labelH;
    const gridH = 2 * cellH + gap;
    const dividerH = 1 + 2 * 7; // divider + marginVertical 7
    const chromeH = 2 * border + 2 * padding;
    const destinationH = chromeH + gridH + dividerH + externalH;
    const fullH = destinationH + 2 * partnerH + 2 * 6; // rows + their marginBottom

    // Destination preview map is 220 tall, panel anchored top:14.
    assert.ok(destination.includes('height: 220'), 'destination preview height pinned');
    assert.ok(
      destinationH + 14 <= 220,
      `panel without partner rows (${destinationH}) fits the 220 destination preview`
    );
    // Drive map box is 352 tall.
    assert.ok(/driveMapBox: \{\s+width: '100%',\s+height: 352/.test(screen), 'drive map 352');
    assert.ok(fullH + 14 <= 352, `full panel (${fullH}) fits the 352 drive map`);
    // Content-sized: no fixed panel height to cover the map.
    const panelStyle = bar.slice(bar.indexOf('  panel: {'), bar.indexOf('  styleGrid: {'));
    assert.ok(!/\n    height:/.test(panelStyle), 'panel height is content-sized, never fixed');
    assert.ok(panelStyle.includes('right: 74'), 'panel anchored beside the action bar');
    assert.ok(panelStyle.includes('top: 14'), 'panel aligned with the bar top');
  });

  test('3. Small/landscape safe: width clamps to the window, spring entry kept', () => {
    assert.ok(bar.includes('useWindowDimensions'), 'panel reacts to window size');
    assert.ok(
      bar.includes('Math.max(132, Math.min(MAP_PANEL_WIDTH, windowWidth - 74 - 12))'),
      'width clamped so a 12px left margin survives narrow screens'
    );
    assert.ok(bar.includes('width: mapPanelWidthForWindow(windowWidth)'), 'clamped width applied');
    assert.ok(bar.includes('Animated.spring(progress, {'), 'smooth spring entry preserved');
    assert.ok(bar.includes('useNativeDriver: true'), 'animation on the native driver');
  });

  test('4. Selected style is unmistakable: cobalt ring, tint, check badge, a11y', () => {
    assert.ok(bar.includes('borderColor: selected ? colors.cobalt : colors.line'), 'cobalt ring');
    assert.ok(bar.includes('thumbSelectedTint'), 'selected tint overlay');
    assert.ok(bar.includes('styles.thumbCheck'), 'selected check badge');
    assert.ok(bar.includes('<AppIcon name="confirm" size={10}'), 'check glyph in the badge');
    assert.ok(bar.includes('accessibilityState={{ selected }}'), 'selected state exposed');
    // Border is always 2px: selecting never shifts the layout.
    const wrap = bar.slice(bar.indexOf('styleThumbWrap: {'));
    assert.ok(wrap.slice(0, 400).includes('borderWidth: 2,'), 'constant border width');
    assert.ok(!bar.includes('borderWidth: selected ? 2 : 1'), 'no layout-shifting border toggle');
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
    assert.equal(ctx.split('return channel.send({').length - 1, 2, 'both helpers return the promise');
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
      vibe.indexOf('if (!channel) return false;') < vibe.indexOf('setActiveVibe({'),
      'no "You" overlay when there is no channel to send on'
    );
    assert.ok(vibe.includes("if (result !== 'ok')"), 'broadcast failure reported');
    assert.ok(
      vibe.includes('lastVibeSentAtRef.current = 0;'),
      'failed send clears the cooldown so an immediate retry lands'
    );
    assert.ok(vibe.includes('return true;'), 'cooldown tap counts as accepted (sheet closes)');
    const msg = screen.slice(
      screen.indexOf('const handleSendCustomMessage'),
      screen.indexOf('// Quick Play/Pause')
    );
    assert.ok(msg.includes('Promise<boolean>'), 'message handler reports acceptance');
    assert.ok(
      msg.indexOf('if (!channel) return false;') < msg.indexOf('setActiveVibe({'),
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
