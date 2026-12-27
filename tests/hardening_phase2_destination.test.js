// Hardening pass, Phase 2: shared destination and route suggestions
// (S4-S6, S23; T-101..T-104, T-106, T-112..T-117).
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTsModule, loadGraph, readSrc, startSessionsApi, deferred } = require('./helpers/harness');

console.warn = () => {};
console.log = () => {};
console.error = () => {};

const D = loadGraph('frontend/src/utils/destinationSync.ts', { pkgRoot: 'frontend' });
const R = loadTsModule('frontend/src/utils/routeProposalMatch.ts');
const Save = loadTsModule('frontend/src/services/destinationSave.ts');

const T = 1_800_000_000_000;
const A = { name: 'Airport', lat: 18.58, lng: 73.91 };
const B = { name: 'Beach', lat: 15.5, lng: 73.7 };
const blank = () => ({
  myDestination: null, destinationVersion: 0, destinationServerVersion: null,
  destinationLastChange: null, routeProposal: null, routeProposalQueue: [],
  outgoingRouteProposal: null, pendingDestination: null,
});

test('T-101 S4: malformed or hostile destinations are rejected, extras stripped', () => {
  for (const bad of [
    null, 'x', {}, { name: 'X' }, { name: 'X', lat: '1', lng: 2 }, { name: 'X', lat: 999, lng: 2 },
    { name: 'X', lat: 1, lng: 181 }, { name: 'X', lat: NaN, lng: 2 }, { name: {}, lat: 1, lng: 2 },
    { name: 'x'.repeat(10_000), lat: 1, lng: 2 }, { name: '   ', lat: 1, lng: 2 },
  ]) assert.equal(D.parseDestination(bad), null, JSON.stringify(bad)?.slice(0, 40));
  assert.deepEqual(D.parseDestination({ name: ' Airport ', lat: 18.58, lng: 73.91, evil: 1 }), A);
});

const admit = (over = {}) => D.admitDestinationChange({
  senderId: 'b', serverVersion: undefined, knownServerVersion: null, lastChange: null,
  recentBySender: new Map(), nowMs: T, ...over,
});
const by = (userId, atMs) => ({ userId, displayName: userId, atMs, kind: 'set' });

test('T-101/T-102: unversioned changes obey the 8 s other-person cooldown', () => {
  assert.equal(admit({ lastChange: by('a', T - 7_900) }).ok, false);
  assert.equal(admit({ lastChange: by('a', T - 8_000) }).ok, true);
  assert.equal(admit({ lastChange: by('b', T - 100) }).ok, true, 'own change again');
  assert.equal(admit().ok, true);
});

test('T-101: the server version orders changes across senders', () => {
  assert.equal(admit({ serverVersion: 7, knownServerVersion: 6, lastChange: by('a', T - 10) }).ok, true);
  assert.equal(admit({ serverVersion: 6, knownServerVersion: 6 }).ok, false);
  assert.equal(admit({ serverVersion: 5, knownServerVersion: 6 }).ok, false);
  const forged = admit({ serverVersion: 9e15, knownServerVersion: 6 });
  assert.equal(forged.serverVersion, null, 'a forged jump cannot outrank later changes');
});

test('T-101: one phone cannot flip the destination without limit', () => {
  const recentBySender = new Map();
  let ok = 0;
  for (let i = 0; i < 50; i++) {
    if (admit({ recentBySender, serverVersion: i + 1, knownServerVersion: null, nowMs: T + i * 100 }).ok) ok += 1;
  }
  assert.equal(ok, 5);
  assert.equal(admit({ recentBySender, senderId: 'c', nowMs: T + 5000 }).ok, true, 'others unaffected');
  assert.equal(admit({ recentBySender, nowMs: T + 60_000 }).ok, true, 'recovers');
});

function harness(respond, over = {}) {
  const log = [];
  let state = { ...blank(), myDestination: A, destinationServerVersion: 3, destinationLastChange: by('a', T),
    routeProposal: { id: 'p' }, routeProposalQueue: [{ id: 'p' }], outgoingRouteProposal: { proposalId: 'mine', votes: { x: 'accepted' } } };
  const before = state;
  const deps = {
    fetcher: async (...a) => { log.push('save'); return respond(...a); },
    sessionId: 's1', destination: B, changeId: 'c1',
    apply: () => { log.push('apply'); state = D.applyDestination(state, { destination: B, lastChange: by('me', T), changeId: 'c1' }, T); },
    confirm: (v) => { state = D.confirmDestination(state, { changeId: 'c1', destination: B, serverVersion: v }, T); },
    rollback: () => { state = D.rollbackDestination(state, 'c1'); },
    broadcast: (v) => log.push(`broadcast:${v}`),
    refused: (m) => log.push(`refused:${m}`),
    ...over,
  };
  return { log, before, run: () => Save.changeDestination(deps), get state() { return state; }, set state(s) { state = s; } };
}
const http = (status, body = {}) => ({ ok: status < 300, status, json: async () => body });

for (const status of [400, 403, 404, 409, 410, 429, 500, 503]) {
  test(`T-103 S6: HTTP ${status} undoes the change completely and tells nobody else`, async () => {
    const h = harness(() => http(status, { retryAfterMs: 3000 }));
    assert.equal(await h.run(), false);
    assert.deepEqual(h.state, h.before, 'destination, attribution, suggestions and tally restored');
    assert.ok(!h.log.some((l) => l.startsWith('broadcast')));
    assert.ok(h.log.some((l) => l.startsWith('refused:') && l.length > 20));
  });
}

test('T-103 S6: offline undoes the change; a driver starting alone keeps it', async () => {
  const down = () => { throw new TypeError('Network request failed'); };
  const group = harness(down);
  assert.equal(await group.run(), false);
  assert.deepEqual(group.state, group.before);
  const alone = harness(down, { alone: true });
  assert.equal(await alone.run(), true);
  assert.deepEqual(alone.state.myDestination, B);
});

test('T-103: saved first, announced after, with the server version', async () => {
  const h = harness(() => http(200, { destinationVersion: 4 }));
  assert.equal(await h.run(), true);
  assert.deepEqual(h.log, ['apply', 'save', 'broadcast:4']);
  assert.equal(h.state.destinationServerVersion, 4);
  assert.equal(h.state.pendingDestination, null);
});

test('T-103/T-106: another change landing during my save is never undone by it', async () => {
  const gate = deferred();
  const h = harness(() => gate.promise);
  const done = h.run();
  const other = { name: 'Cafe', lat: 1, lng: 1 };
  h.state = D.applyDestination(h.state, { destination: other, serverVersion: 4 }, T);
  gate.resolve(http(409));
  await done;
  assert.deepEqual(h.state.myDestination, other);

  const late = harness(() => http(200, { destinationVersion: 4 }));
  late.state = { ...late.state };
  const p = late.run();
  late.state = D.applyDestination(late.state, { destination: other, serverVersion: 5 }, T);
  await p;
  assert.deepEqual(late.state.myDestination, other, 'newer version stands');
});

test('T-106: an old server reply cannot undo a newer or unsaved destination', () => {
  const shown = { ...blank(), myDestination: A, destinationServerVersion: 5 };
  assert.equal(D.serverRowIsNews(shown, 4), false);
  assert.equal(D.serverRowIsNews(shown, 5), true);
  assert.equal(D.serverRowIsNews(shown, 6), true);
  const saving = D.applyDestination(shown, { destination: B, changeId: 'c' }, T);
  assert.equal(D.serverRowIsNews(saving, 5), false, 'reply from before my save');
  assert.equal(D.serverRowIsNews(saving, 6), true, 'someone else got there first');
});

test('T-112 S5: suggestions are tied to the destination version, not only its name', () => {
  const now = (serverVersion, name = 'Home') => ({ name, serverVersion });
  const p = { destinationName: 'Home', destinationVersion: 4 };
  assert.equal(R.isProposalObsolete(p, now(4)), false);
  assert.equal(R.isProposalObsolete(p, now(5)), true, 'same name, different place');
  assert.equal(R.isProposalObsolete(p, null), true, 'cleared');
  assert.equal(R.isProposalObsolete({ destinationName: 'Home' }, now(5)), false, 'older app: name decides');
  assert.equal(R.isProposalObsolete({ destinationName: 'Home' }, now(5, 'Work')), true);
  const screen = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
  assert.ok(screen.includes('destinationVersion: destinationServerVersion ?? undefined'), 'the caller sends it');
});

test('T-113 S23: a suggestion closes after two minutes, on every path', () => {
  const p = { expiresAtMs: R.proposalDeadline(undefined, T) };
  assert.equal(R.isProposalExpired(p, T + 119_000), false);
  assert.equal(R.isProposalExpired(p, T + 121_000), true);
  assert.equal(R.proposalDeadline(5_000, T), T + 5_000);
  assert.equal(R.proposalDeadline(9e9, T), T + 120_000, 'sender cannot extend it');
  assert.equal(R.proposalDeadline(-1, T), T);
});

const ID = '11111111-1111-4111-8111-111111111111';
const session = (over = {}) => ({
  id: ID, code: 'ABC234', status: 'active', creator_id: 'host', partner_id: 'm1', max_participants: 5,
  created_at: new Date().toISOString(), activated_at: new Date().toISOString(),
  destination_version: 0, destination_name: null, destination_lat: null, destination_lng: null,
  destination_set_by: null, destination_set_at: null, ...over,
});
async function api(options, fn) {
  const a = await startSessionsApi({
    ...options,
    tables: { sessions: [session(options.session)], users: [], session_route_proposals: [],
      session_participants: ['host', 'm1', 'm2'].map((user_id, i) => ({ session_id: ID, user_id, role: i ? 'member' : 'host', color_index: i })) },
  });
  try { await fn(a); } finally { await a.close(); }
}
const put = (a, user, d) => a.call('POST', `/${ID}/destination`, user,
  d ? { destinationName: d.name, destinationLat: d.lat, destinationLng: d.lng } : { clear: true });

test('T-102: rights and cooldown matrix on the real route', async () => {
  await api({}, async (a) => {
    const row = a.tables.sessions[0];
    const age = (ms) => { row.destination_set_at = new Date(Date.now() - ms).toISOString(); };
    assert.equal((await put(a, 'm2', A)).status, 200, 'third member may set it');
    assert.equal((await put(a, 'm2', B)).status, 200, 'own change is instant');
    assert.equal((await put(a, 'm2', null)).status, 200, 'and clear');
    assert.equal((await put(a, 'host', A)).status, 429);
    age(7_500);
    assert.equal((await put(a, 'host', A)).status, 429);
    age(8_000);
    assert.equal((await put(a, 'host', A)).status, 200);
    assert.equal(row.destination_set_by, 'host');
    assert.equal((await put(a, 'stranger', B)).status, 403);
    for (const bad of [{ ...A, lat: 91 }, { ...A, name: '' }, { ...A, name: 'x'.repeat(201) }]) {
      assert.equal((await put(a, 'host', bad)).status, 400);
    }
    row.status = 'ended';
    assert.equal((await put(a, 'host', B)).status, 410);
  });
});

test('T-102: of two simultaneous changes one wins and the other gets 409', async () => {
  let raced = false;
  const options = {};
  options.hooks = { before: (r) => {
    if (r.table === 'sessions' && r.op === 'update' && !raced) { raced = true; options.api.tables.sessions[0].destination_version = 9; }
  } };
  await api(options, async (a) => {
    options.api = a;
    assert.equal((await put(a, 'host', A)).status, 409);
    assert.equal(a.tables.sessions[0].destination_name, null);
  });
});

test('T-104: setting the same destination again makes no new version and no cooldown', async () => {
  await api({}, async (a) => {
    assert.equal((await put(a, 'host', A)).body.destinationVersion, 1);
    const again = await put(a, 'm1', A);
    assert.equal(again.status, 200);
    assert.equal(again.body.destinationVersion, 1);
    assert.equal(a.tables.sessions[0].destination_set_by, 'host', 'attribution unchanged');
  });
});

const proposal = (over = {}) => ({
  proposalId: 'prop-abc12345', destinationName: 'Airport', alternativeRouteSummary: 'NH 48', corridorRoads: ['NH 48'],
  distanceMeters: 1000, durationSeconds: 100, deltaDistanceMeters: 1, deltaDurationSeconds: 1, ...over,
});

test('T-112 S5: a suggestion for an older destination is refused by the server', async () => {
  await api({ session: { destination_version: 5, destination_name: 'Airport' } }, async (a) => {
    assert.equal((await a.call('POST', `/${ID}/route-proposal`, 'm2', proposal({ destinationVersion: 4 }))).status, 409);
    assert.equal((await a.call('POST', `/${ID}/route-proposal`, 'm2', proposal({ destinationVersion: 5 }))).status, 201);
  });
});

test('T-117: suggestions carrying positions or unknown fields never reach storage', async () => {
  await api({}, async (a) => {
    for (const extra of [
      { coordinates: [[1, 2]] }, { geometry: {} }, { polyline: 'abc' }, { origin: { latitude: 1, longitude: 2 } }, { surprise: 1 },
    ]) {
      const res = await a.call('POST', `/${ID}/route-proposal`, 'm1', proposal(extra));
      assert.equal(res.status, 400, JSON.stringify(extra));
    }
    assert.equal(a.tables.session_route_proposals.length, 0);
    const longName = 'x'.repeat(200); // a destination may be this long
    const ok = await a.call('POST', `/${ID}/route-proposal`, 'm1', proposal({ destinationName: longName }));
    assert.equal(ok.status, 201, 'the same suggestion without them is fine');
  });
});
