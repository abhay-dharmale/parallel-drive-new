// Delta audit 2026-12-31: gaps found in the five applied decisions.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadGraph, readSrc } = require('./helpers/harness');

const fresh = (p) => loadGraph(p, { pkgRoot: 'frontend' });
const cad = fresh('frontend/src/services/locationCadence.ts');
const { PARTICIPANT_STALE_MS } = fresh('frontend/src/utils/participants.ts');

/** Longest silence and sends per hour at a steady speed. */
function drive({ kmh, gap, nav = false, screenOn, fixMs, quality = 'live' }) {
  const v = kmh / 3.6;
  const cadence = cad.locationCadence({
    speedMps: v, partnerGapM: gap, navigating: nav, meeting: false, screenOn, quality,
  });
  let last = 0;
  let sends = 0;
  let longest = 0;
  for (let t = 1; t < 3_600_000; t += fixMs) {
    const open = cad.shouldBroadcastFix({
      cadence, nowMs: t, lastBroadcastAtMs: last,
      displacementM: sends ? (v * (t - last)) / 1000 : null,
    });
    if (!open) continue;
    if (sends) longest = Math.max(longest, t - last);
    sends += 1;
    last = t;
  }
  return { sends, longest };
}

test('a far driver who is moving never looks "last seen" on a healthy phone', () => {
  // The background task gets a fix every 10 s, the open app every 4 s or 1 s.
  for (const kmh of [10, 30, 50, 90, 120]) {
    for (const quality of ['live', 'weak']) {
      for (const [screenOn, fixMs] of [[false, 10_000], [false, 4_000], [true, 4_000], [true, 1_000]]) {
        const r = drive({ kmh, gap: 8000, screenOn, fixMs, quality });
        assert.ok(r.longest < PARTICIPANT_STALE_MS,
          `${kmh} km/h, ${quality}, screen ${screenOn}, fix ${fixMs}: ${r.longest} ms`);
      }
    }
  }
});

test('far apart still sends far less, close is unchanged', () => {
  const nav = { kmh: 90, nav: true, screenOn: true, fixMs: 1000 };
  assert.equal(drive({ ...nav, gap: 8000 }).sends, 450);
  assert.equal(drive({ ...nav, gap: 300 }).sends, 3600);
});

const layers = require('./fixtures/openfreemap-dark-layers.json').layers;
const PREFIX = { background: ['background-'], fill: ['fill-'], line: ['line-'], symbol: ['text-', 'icon-'] };

test('navy map: every colour fits its layer type, on the real map style', () => {
  const { navyDarkMapStyle } = fresh('frontend/src/utils/darkMapStyle.ts');
  for (const l of navyDarkMapStyle({ layers }).layers) {
    for (const key of Object.keys(l.paint ?? {})) {
      assert.ok(PREFIX[l.type].some((p) => key.startsWith(p)), `${l.id} (${l.type}) got ${key}`);
    }
    if (/^highway_name/.test(l.id)) assert.equal(l.paint['text-color'], '#A8B2D1', l.id);
  }
});

test('navy map: a failed download is tried again; a good one is reused at once', async () => {
  const m = fresh('frontend/src/utils/darkMapStyle.ts');
  let calls = 0;
  const offline = async () => { calls += 1; throw new Error('offline'); };
  const online = async () => { calls += 1; return { ok: true, json: async () => ({ layers }) }; };
  assert.equal(await m.loadNavyDarkMapStyle(offline), null);
  assert.equal(m.navyDarkMapStyleNow(), null);
  const style = await m.loadNavyDarkMapStyle(online);
  assert.ok(style);
  assert.equal(await m.loadNavyDarkMapStyle(online), style);
  assert.equal(m.navyDarkMapStyleNow(), style);
  assert.equal(calls, 2);
  const hook = readSrc('frontend/src/components/MapActionBar.tsx');
  assert.match(hook, /useState<MapStyleSpec \| null>\(navyDarkMapStyleNow\)/);
  assert.match(hook, /setTimeout\(tryLoad, NAVY_RETRY_MS\)/);
});

test('white text on a filled blue button is readable in both themes', () => {
  const { LightColors, DarkColors } = loadGraph('frontend/src/utils/theme.tsx', {
    pkgRoot: 'frontend',
    stubs: {
      react: { __esModule: true, default: {}, createContext: () => ({}) },
      'react-native': {},
      '@react-native-async-storage/async-storage': {},
    },
  });
  const lum = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    .reduce((s, c, i) => s + c * [0.2126, 0.7152, 0.0722][i], 0);
  for (const c of [LightColors, DarkColors]) assert.ok(1.05 / (lum(c.cobaltFill) + 0.05) >= 4.5);
  const filled = {
    'components/AppChip': 2, 'components/StatusSheet': 7, 'components/DestinationCard': 1,
    'components/NotificationSettingsModal': 1, 'components/NotificationHost': 1,
    'components/NavInviteModal': 1, 'components/RouteProposalModal': 1,
    'components/SessionContinuationModal': 1, 'components/PrivacyDisclosureModal': 1,
    'components/ProPaywallModal': 1, 'components/MusicTab': 3,
    'navigation/RootNavigator': 1, 'screens/ActiveDriveScreen': 2,
  };
  for (const [file, n] of Object.entries(filled)) {
    assert.equal(readSrc(`frontend/src/${file}.tsx`).split('colors.cobaltFill').length - 1, n, file);
  }
});

test('website does not claim your own position is rounded for routing', () => {
  const site = readSrc('website/index.html');
  assert.doesNotMatch(site, /Positions shared for routing are rounded/);
  assert.match(site, /your own route[^<]*exact start point/i);
});
