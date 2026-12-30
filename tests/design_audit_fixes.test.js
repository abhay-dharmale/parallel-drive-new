// Design + full-run audit (2026-12-30). Behaviour first: the real
// StatusSheet runs here with stubbed native parts.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadGraph, readSrc, deferred } = require('./helpers/harness');
const { createHookRunner } = require('./helpers/hooks');

const MIN = 60_000;

// ── Contrast ──────────────────────────────────────────────────
const luminance = (hex) => {
  const [r, g, b] = [1, 3, 5]
    .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

// ── StatusSheet on a hook runner ──────────────────────────────
function mountSheet(props) {
  const runner = createHookRunner();
  const createElement = (type, p, ...children) => ({
    type,
    props: { ...p, children: children.length ? children : p?.children },
  });
  const React = { ...runner.react, createElement, Fragment: 'Fragment' };
  React.default = React;
  React.__esModule = true;
  const anim = { start: (cb) => cb?.({ finished: true }) };
  const notices = [];
  const rn = {
    View: 'View', Text: 'Text', TextInput: 'TextInput', ScrollView: 'ScrollView', TouchableOpacity: 'TouchableOpacity',
    StyleSheet: { create: (s) => s, absoluteFillObject: {}, flatten: (s) => Object.assign({}, ...[s].flat(9).filter(Boolean)) },
    Platform: { OS: 'android', select: (o) => o.android ?? o.default },
    Keyboard: { dismiss() {} },
    BackHandler: { addEventListener: () => ({ remove() {} }) },
    Easing: { out: (x) => x, in: (x) => x, ease: 0, cubic: 0 },
    Animated: {
      Value: class { stopAnimation() {} setValue() {} },
      View: 'Animated.View',
      timing: () => anim, spring: () => anim, parallel: () => anim,
    },
  };
  const theme = loadColors();
  const passthrough = new Proxy({}, { get: (_t, k) => (k === '__esModule' ? true : 'AppIcon') });
  const Sheet = loadGraph('frontend/src/components/StatusSheet.tsx', {
    pkgRoot: 'frontend',
    stubs: {
      react: React,
      'react-native': rn,
      'react-native-safe-area-context': { useSafeAreaInsets: () => ({ bottom: 0, top: 0 }) },
      'expo-haptics': {
        impactAsync: async () => {}, notificationAsync: async () => {}, selectionAsync: async () => {},
        ImpactFeedbackStyle: {}, NotificationFeedbackType: {},
      },
      'frontend/src/components/AppIcon': passthrough,
      'frontend/src/utils/theme': { useTheme: () => ({ colors: theme.LightColors, isDark: false }) },
      'frontend/src/utils/useKeyboardHeight': { useKeyboardHeight: () => ({ keyboardHeight: 0 }) },
      'frontend/src/context/NotificationContext': { useNotification: () => ({ notify: (n) => notices.push(n) }) },
      'frontend/src/context/AppContext': {
        useChannel: () => ({}),
        useAppSelector: () => ({ id: 'me', displayName: 'Me' }),
        broadcastVibe: async () => 'ok',
        broadcastMessage: async () => 'ok',
      },
    },
  }).default;
  let tree = runner.render(Sheet, props);
  const nodes = () => {
    const out = [];
    (function walk(n) {
      if (Array.isArray(n)) return n.forEach(walk);
      if (!n || typeof n !== 'object' || !n.props) return;
      out.push(n);
      walk(n.props.children);
    })(tree);
    return out;
  };
  return {
    notices,
    update(patch) { tree = runner.update(patch); },
    flush() { tree = runner.flush(); },
    byLabel: (label) => nodes().find((n) => n.props.accessibilityLabel === label),
    input: () => nodes().find((n) => n.type === 'TextInput'),
    text: () => nodes().filter((n) => n.type === 'Text').map((n) => [n.props.children].flat(9).join('')),
    flat: rn.StyleSheet.flatten,
  };
}

function loadColors() {
  return loadGraph('frontend/src/utils/theme.tsx', {
    pkgRoot: 'frontend',
    stubs: {
      react: { __esModule: true, default: {}, createContext: () => ({}) },
      'react-native': {},
      '@react-native-async-storage/async-storage': {},
    },
  });
}

const targets = [
  { userId: 'r', displayName: 'Riya', colorIndex: 1 },
  { userId: 'o', displayName: 'Omar', colorIndex: 2 },
];

test('a private note that fails to send reopens still private, never to Everyone', async () => {
  const sent = [];
  const reply = deferred();
  let open = true;
  const sheet = mountSheet({
    visible: true, targets, partnerName: 'Riya',
    onClose: () => { open = false; },
    onReopen: () => { open = true; },
    onSendMessage: (text, _e, to) => { sent.push({ text, to }); return sent.length === 1 ? reply.promise : true; },
  });
  sheet.byLabel('Send only to Omar').props.onPress();
  sheet.flush();
  sheet.input().props.onChangeText('running late, just us');
  sheet.flush();
  const first = sheet.byLabel('Send custom note').props.onPress();
  sheet.update({ visible: open });
  reply.resolve(false);
  await first;
  sheet.update({ visible: open });
  assert.equal(open, true, 'the sheet reopens');
  assert.equal(sheet.input().props.value, 'running late, just us');
  assert.ok(sheet.text().includes('To Omar only'), sheet.text().join(' | '));
  await sheet.byLabel('Send custom note').props.onPress();
  assert.deepEqual(sent.map((s) => s.to), ['o', 'o']);
  assert.ok(!/Riya/.test(sheet.notices[0].message), 'does not name the wrong driver');
});

test('a normal reopen still starts at Everyone', () => {
  const sheet = mountSheet({ visible: true, targets, onClose() {} });
  sheet.byLabel('Send only to Omar').props.onPress();
  sheet.flush();
  sheet.update({ visible: false });
  sheet.update({ visible: true });
  assert.ok(sheet.text().includes('To everyone in this drive'));
});

test('target chips are at least 44dp to touch', () => {
  const sheet = mountSheet({ visible: true, targets, onClose() {} });
  for (const label of ['Send to everyone', 'Send only to Omar']) {
    const chip = sheet.byLabel(label);
    const slop = chip.props.hitSlop ?? { top: 0, bottom: 0 };
    assert.ok((sheet.flat(chip.props.style).minHeight ?? 0) + slop.top + slop.bottom >= 44, label);
  }
});

test('my own phone being offline is not proof that the host is silent', () => {
  const L = loadGraph('frontend/src/utils/driveLease.ts', { pkgRoot: 'frontend' });
  const now = Date.now();
  const at = (ms) => new Date(now + ms).toISOString();
  const input = {
    roster: [
      { userId: 'host', role: 'host', lastSeenAt: at(-12 * MIN) },
      { userId: 'me', role: 'member', lastSeenAt: at(-12 * MIN) },
    ],
    userId: 'me', isSelf: true, nowMs: now, endsAtMs: now + 20 * MIN,
  };
  assert.equal(L.canStandInExtend({ ...input, selfOffline: true }), false);
  assert.equal(L.canStandInExtend({ ...input, selfOffline: false }), true);
  assert.match(
    readSrc('frontend/src/screens/ActiveDriveScreen.tsx'),
    /selfOffline: appState\.connectionQuality === 'offline'/
  );
});

test('secondary and status text stay readable in both themes (4.5:1)', () => {
  const { LightColors, DarkColors, statusTextColor } = loadColors();
  for (const c of [LightColors, DarkColors]) {
    const surfaces = [c.background, c.surface, c.surfaceContainer].filter((s) => s.startsWith('#'));
    for (const bg of surfaces) {
      assert.ok(contrast(c.textSecondary, bg) >= 4.5, `secondary ${c.textSecondary} on ${bg}`);
      assert.ok(contrast(c.onSurfaceVariant, bg) >= 4.5, `variant on ${bg}`);
      for (const kind of ['live', 'stale']) {
        const color = statusTextColor(kind, c.isDark);
        assert.ok(contrast(color, bg) >= 4.5, `${kind} ${color} on ${bg}`);
      }
    }
  }
  const screen = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
  assert.doesNotMatch(screen, /\bcolor: partnerOffline[\s\S]{0,120}'#(F59E0B|22C55E)'/);
});

test('a long sender name leaves room for the vibe text', () => {
  const overlay = readSrc('frontend/src/components/VibeOverlay.tsx');
  const sender = overlay.slice(overlay.indexOf('styles.pillSender') - 200, overlay.indexOf('toUpperCase()'));
  assert.match(sender, /numberOfLines=\{1\}/);
  assert.match(overlay, /pillSender: \{[^}]*maxWidth: '\d+%'/);
});

test('TalkBack hears how far and how fresh each driver is', () => {
  const screen = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
  assert.equal(screen.match(/`Select \$\{record\.displayName\}, \$\{memberStatus\}`/g)?.length, 2);
});

test('website download links open the releases list, never one version', () => {
  const html = readSrc('website/index.html');
  const links = html.match(/https:\/\/github\.com\/abhay-dharmale\/parallel-drive-new\/releases[^"]*/g);
  assert.equal(links.length, 4);
  for (const link of links) assert.equal(link, 'https://github.com/abhay-dharmale/parallel-drive-new/releases');
  assert.doesNotMatch(readSrc('website/README.md'), /releases\/tag/);
});

test('website does not promise what the app does not do', () => {
  const html = readSrc('website/index.html');
  // Votes are a tally, never binding; there is no hand-over button.
  assert.doesNotMatch(html, /tally decides|group votes|hand over hosting|handed over/i);
  assert.doesNotMatch(html, /next APK build|next build/i);
});

test('a vibe badge is credited only to the driver who sent it', () => {
  const { badgeBelongsTo } = loadGraph('frontend/src/utils/driveScreenFormat.ts', { pkgRoot: 'frontend' });
  assert.equal(badgeBelongsTo('meera', 'riya'), false);
  assert.equal(badgeBelongsTo('riya', 'riya'), true);
  assert.equal(badgeBelongsTo(undefined, 'riya'), true);
  assert.match(readSrc('frontend/src/screens/ActiveDriveScreen.tsx'),
    /partnerStatus && badgeBelongsTo\(partnerStatus\.fromUserId, effectivePartner\?\.id\)/);
});

test('a long partner name shortens; it never pushes End off the screen', () => {
  const src = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
  for (const name of ['livePartnerRow', 'partnerLiveChip', 'partnerLiveName']) {
    assert.match(src, new RegExp(`  ${name}: \\{\\n    flexShrink: 1,`), name);
  }
  assert.match(src, /styles\.partnerLiveName, \{ color: partnerChipColor \}\]\}\n\s+numberOfLines=\{1\}/);
});

test('Home can scroll when a short phone or big text needs it', () => {
  const src = readSrc('frontend/src/screens/HomeScreen.tsx');
  assert.match(src, /contentContainerStyle=\{styles\.content\}/);
  assert.match(src, /  content: \{\n    flexGrow: 1,/);
  assert.match(src, /size=\{heroSize\}/);
});

test('the drive map is 416dp, and gives way only on short phones', () => {
  const { driveMapHeight } = loadGraph('frontend/src/utils/driveScreenFormat.ts', { pkgRoot: 'frontend' });
  for (const h of [756, 800, 914, 1000]) assert.equal(driveMapHeight(h), 416);
  assert.equal(driveMapHeight(640), 300);
  assert.equal(driveMapHeight(411), 220);
});

test('End button text is readable on both themes (4.5:1)', () => {
  const { LightColors, DarkColors } = loadColors();
  const src = readSrc('frontend/src/components/AppButton.tsx');
  const [, dark, light] = src.match(/case 'destructive':[\s\S]*?isDark \? '(#\w{6})' : '(#\w{6})'/);
  assert.ok(contrast(dark, DarkColors.error) >= 4.5);
  assert.ok(contrast(light, LightColors.error) >= 4.5);
});

test('recenter keeps drivers clear of the map buttons', () => {
  const [, right] = readSrc('frontend/src/components/DriveMap.tsx').match(/padding: \{ top: 68, right: (\d+)/);
  assert.ok(Number(right) >= 14 + 56 + 24);
});

test('chips and tiles scroll; the note row stays above the keyboard', () => {
  const src = readSrc('frontend/src/components/StatusSheet.tsx');
  const open = src.indexOf('<ScrollView');
  const close = src.indexOf('</ScrollView>');
  assert.ok(open > 0 && open < src.indexOf('styles.targetRow}'));
  assert.ok(close > src.indexOf('STATUS_TILES.map(') && close < src.indexOf('styles.noteRow,'));
  assert.match(src.slice(open, close), /keyboardShouldPersistTaps="handled"/);
  assert.match(src, /sheetBody: \{\s+flexGrow: 0,\s+flexShrink: 1,/);
});

test('a driver has one colour on the map, in the sheet and in the vibe bubble', () => {
  const { participantColor, seenColorIndex } = loadGraph('frontend/src/utils/participants.ts', { pkgRoot: 'frontend' });
  const riya = { userId: 'r', colorIndex: 1 };
  const onMap = participantColor(riya, { isLegacyPartner: true });
  assert.equal(participantColor({ colorIndex: seenColorIndex(riya.colorIndex, 'r', 'r') }), onMap);
  assert.equal(seenColorIndex(2, 'v', 'r'), 2);
  assert.equal(seenColorIndex(null, 'r', 'r'), null);
  assert.match(readSrc('frontend/src/components/StatusSheet.tsx'), /isLegacyPartner: target\.userId === partnerId/);
  const drive = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
  assert.match(drive, /fromColorIndex: seenColorIndex\(/);
  assert.match(drive, /partnerId=\{partnerSlice\?\.id\}/);
});

// ── Privacy consent before any drive ──────────────────────────
function mountConsent({ stored = null, failRead = false, focused = true } = {}) {
  const runner = createHookRunner();
  const React = { ...runner.react, __esModule: true };
  React.default = React;
  const store = { value: stored };
  const screen = { focused };
  const { usePrivacyConsent } = loadGraph('frontend/src/hooks/usePrivacyConsent.ts', {
    pkgRoot: 'frontend',
    stubs: {
      react: React,
      '@react-navigation/native': { useIsFocused: () => screen.focused },
      '@react-native-async-storage/async-storage': {
        __esModule: true,
        default: {
          getItem: async () => { if (failRead) throw new Error('disk'); return store.value; },
          setItem: async (_k, v) => { store.value = v; },
        },
      },
      'frontend/src/components/PrivacyDisclosureModal': { PRIVACY_STORAGE_KEY: 'k' },
    },
  });
  const view = runner.render(() => usePrivacyConsent(), {});
  const settle = async () => { await new Promise((r) => setImmediate(r)); return runner.update({}); };
  return { store, screen, view, settle };
}

test('a new user is asked for consent; agreeing is remembered', async () => {
  const c = mountConsent();
  assert.equal((await c.settle()).askConsent, true);
  (await c.settle()).acknowledge();
  assert.equal((await c.settle()).askConsent, false);
  assert.equal(c.store.value, 'true');
});

test('consent: not asked twice, asked when unreadable, and only on the front screen', async () => {
  assert.equal((await mountConsent({ stored: 'true' }).settle()).askConsent, false);
  assert.equal((await mountConsent({ failRead: true }).settle()).askConsent, true);
  assert.equal((await mountConsent({ focused: false }).settle()).askConsent, false);
});

test('every way into a drive asks: Home, name screen, invite link', () => {
  for (const s of ['HomeScreen', 'SetupScreen', 'JoinScreen']) {
    const src = readSrc(`frontend/src/screens/${s}.tsx`);
    assert.match(src, /usePrivacyConsent\(\)/, s);
    assert.match(src, /<PrivacyDisclosureModal\s+visible=\{[^}]*askConsent/, s);
  }
});

test('a long note can be read: three lines, own sender line, more time', () => {
  const { isLongNote, vibeDisplayMs } = loadGraph('frontend/src/utils/vibes.ts', { pkgRoot: 'frontend' });
  const note = 'Stop at the next fuel pump please, I need air in the front left tyre too, thanks';
  assert.equal(isLongNote('message', note), true);
  assert.equal(isLongNote('message', 'Fuel stop'), false);
  assert.equal(isLongNote('vibe', note), false);
  assert.equal(vibeDisplayMs(false), 3500);
  assert.equal(vibeDisplayMs(true), 7000);
  const src = readSrc('frontend/src/components/VibeOverlay.tsx');
  assert.match(src, /numberOfLines=\{longNote \? 3 : 1\}/);
  assert.match(src, /vibeDisplayMs\(longNote\)/);
  assert.match(src, /singleLineBubble: \{[^}]*minHeight: 46/);
});

test('the loading screen shows the app name in the theme colours, not fixed dark ones', () => {
  assert.match(readSrc('frontend/src/components/LoadingScreen.tsx'), /textColor=\{colors\.onBackground\}\s+mutedColor=\{colors\.onSurfaceVariant\}/);
  const logo = readSrc('frontend/src/components/BrandLogo.tsx');
  assert.match(logo, /styles\.name, \{ color: textColor \}/);
  const { DarkColors } = loadColors();
  assert.ok(contrast(DarkColors.onBackground, DarkColors.background) >= 4.5);
});
