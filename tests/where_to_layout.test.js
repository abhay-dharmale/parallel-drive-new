// "Where to?" on small phones: the real screen runs here with
// stubbed native parts and services.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadGraph } = require('./helpers/harness');
const { createHookRunner } = require('./helpers/hooks');

const PLACE = { name: 'Lonavala', displayName: 'Lonavala, Maharashtra', lat: 18.75, lng: 73.4 };
const OTHER = { name: 'Lonar', displayName: 'Lonar, Maharashtra', lat: 19.98, lng: 76.5 };

function mountWhereTo({ places = [], params = {}, keyboard = 0, height = 914, fontScale = 1 } = {}) {
  const runner = createHookRunner();
  const createElement = (type, p, ...children) => ({
    type,
    props: { ...p, children: children.length ? children : p?.children },
  });
  const React = { ...runner.react, createElement, Fragment: 'Fragment' };
  React.default = React;
  React.__esModule = true;
  const anyStyle = new Proxy({}, { get: () => ({}) });
  const colors = new Proxy({}, { get: () => '#000000' });
  const kb = { height: keyboard };
  const noop = () => {};
  const component = (name) => ({ __esModule: true, default: name });
  const stub = {
    react: React,
    'react-native': {
      View: 'View', Text: 'Text', TextInput: 'TextInput', Pressable: 'Pressable',
      FlatList: 'FlatList', ScrollView: 'ScrollView', ActivityIndicator: 'ActivityIndicator',
      KeyboardAvoidingView: 'KeyboardAvoidingView', Keyboard: { dismiss: noop },
      useWindowDimensions: () => ({ width: 411, height, scale: 1, fontScale }),
      Platform: { OS: 'android' }, StyleSheet: { create: (s) => s },
    },
    'react-native-safe-area-context': { SafeAreaView: 'SafeAreaView' },
    'expo-location': { getForegroundPermissionsAsync: async () => ({ status: 'denied' }), Accuracy: {} },
    'frontend/src/navigation/RootNavigator': {},
    'frontend/src/utils/tokens': { Typography: anyStyle, Spacing: anyStyle, BorderRadius: anyStyle },
    'frontend/src/utils/theme': { useTheme: () => ({ colors, isDark: false, toggleTheme: noop }) },
    'frontend/src/services/geocodingService': { searchPlaces: async () => places },
    'frontend/src/services/supabaseClient': { authFetch: noop, warmUpBackendAndAuth: noop },
    'frontend/src/services/sessionStorage': { saveActiveSession: async () => {} },
    'frontend/src/services/destinationSave': { changeDestination: async () => {} },
    'frontend/src/context/NotificationContext': { useNotification: () => ({ notify: noop }) },
    'frontend/src/services/routingService': {
      getDistanceMeters: () => 1000, fetchDrivingRoute: async () => null,
      setPreferredRouteId: noop,
    },
    'frontend/src/components/DriveMap': component('DriveMap'),
    'frontend/src/components/MapActionBar': { useMapStyle: () => ({ activeMapStyle: {} }) },
    'frontend/src/context/AppContext': {
      useAppState: () => ({ myLocation: null, session: null, user: null }),
      useAppDispatch: () => noop, useSetupChannel: () => noop, useChannel: () => null,
      broadcastDestinationSet: noop,
    },
    'frontend/src/components/AppIcon': component('AppIcon'),
    'frontend/src/components/AppButton': component('AppButton'),
    'frontend/src/hooks/useTapGuard': {
      useTapGuard: () => ({ tryAcquire: () => true, release: noop, isBusy: () => false }),
    },
    'frontend/src/utils/eventId': { newEventId: () => 'e1' },
    'frontend/src/services/sessionGroup': { clientCapabilityFields: () => ({}) },
    'frontend/src/utils/useKeyboardHeight': {
      useKeyboardHeight: () => ({ keyboardHeight: kb.height, isKeyboardVisible: kb.height > 0 }),
    },
  };
  const Screen = loadGraph('frontend/src/screens/DestinationScreen.tsx', {
    pkgRoot: 'frontend',
    stubs: stub,
  }).default;
  const props = {
    navigation: { goBack: noop, reset: noop },
    route: { params: { displayName: 'A', sessionId: '', mode: 'start', ...params } },
  };
  let tree = runner.render(Screen, props);
  const nodes = (from, inScroll = false, out = []) => {
    if (Array.isArray(from)) from.forEach((n) => nodes(n, inScroll, out));
    else if (from && typeof from === 'object') {
      out.push({ ...from, inScroll });
      nodes(from.props?.children, inScroll || from.type === 'ScrollView', out);
    }
    return out;
  };
  const text = (n) =>
    n == null || typeof n === 'boolean' ? ''
      : Array.isArray(n) ? n.map(text).join('')
        : typeof n === 'object' ? text(n.props?.children) : String(n);
  return {
    nodes: () => nodes(tree),
    says: (re) => re.test(text(tree)),
    button: (title) => nodes(tree).find((n) => n.type === 'AppButton' && n.props.title === title),
    row: (name) => nodes(tree).find((n) => n.type === 'Pressable' && text(n).startsWith(name)),
    type: async (value) => {
      nodes(tree).find((n) => n.type === 'TextInput').props.onChangeText(value);
      await new Promise((r) => setTimeout(r, 300));
      tree = runner.flush();
    },
    act: (fn) => { fn(); tree = runner.flush(); },
    unmount: () => runner.unmount(),
  };
}

test('Start driving stays pinned; everything that can grow scrolls', () => {
  const s = mountWhereTo();
  assert.equal(s.button('Start driving').inScroll, false);
  const sizes = s.nodes().filter((n) => /drivers,/.test(n.props?.accessibilityLabel ?? ''));
  assert.equal(sizes.length, 4, 'Pair, Trio, Group, Full convoy');
  assert.ok(sizes.every((n) => n.inScroll));
  s.unmount();
});

test('while typing, the results get the room; Start driving is still there', () => {
  const s = mountWhereTo({ keyboard: 300 });
  assert.equal(s.nodes().some((n) => /drivers,/.test(n.props?.accessibilityLabel ?? '')), false);
  assert.equal(s.button('Skip for now'), undefined);
  assert.ok(s.button('Start driving'));
  s.unmount();
});

test('short phone or big text: only the search box and results stay while typing', () => {
  for (const size of [{ height: 640 }, { height: 800, fontScale: 1.3 }]) {
    const s = mountWhereTo({ keyboard: 300, ...size });
    assert.equal(s.says(/Where to\?/), false);
    assert.equal(s.button('Start driving'), undefined);
    assert.ok(s.nodes().some((n) => n.type === 'TextInput'));
    s.unmount();
    const closed = mountWhereTo(size);
    assert.ok(closed.says(/Where to\?/) && closed.button('Start driving'));
    closed.unmount();
  }
});

test('a search with no result says so, and typing again clears it', async () => {
  const s = mountWhereTo({ places: [] });
  assert.equal(s.says(/No places found/), false);
  await s.type('zzzz');
  assert.equal(s.says(/No places found/), true);
  await s.type('');
  assert.equal(s.says(/No places found/), false);
  s.unmount();
});

test('after a pick only that place stays; tapping it brings the list back', async () => {
  const s = mountWhereTo({ places: [PLACE, OTHER] });
  await s.type('Lona');
  assert.ok(s.row('Lonavala') && s.row('Lonar'));
  s.act(() => s.row('Lonavala').props.onPress());
  assert.ok(s.row('Lonavala'));
  assert.equal(s.row('Lonar'), undefined);
  s.act(() => s.row('Lonavala').props.onPress());
  assert.ok(s.row('Lonar'));
  s.unmount();
});
