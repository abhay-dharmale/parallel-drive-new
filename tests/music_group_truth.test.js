// Full audit 2026-12-29: group music when the first partner is offline,
// who a song is credited to, and who gets the music control.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadGraph, readSrc } = require('./helpers/harness');

const tab = readSrc('frontend/src/components/MusicTab.tsx');
const ctx = readSrc('frontend/src/context/AppContext.tsx');
const ux = () => loadGraph('frontend/src/services/music/musicListUx.ts', { pkgRoot: 'frontend' });

test('resume from the Music tab is timed for the whole group, not only the first partner', () => {
  assert.doesNotMatch(tab, /if \(channel && user && partner\?\.isConnected\)/);
  assert.match(tab, /if \(channel && user && \(partner\?\.isConnected \|\| groupConnected\)\)/);
});

test('a seek carries the shared clock, so a phone with a wrong clock does not shift the others', () => {
  const call = tab.slice(tab.indexOf('broadcastMusicSeek(\n'));
  assert.match(call.slice(0, 400), /session\?\.id,\s*getClockOffsetMs\(\)\s*\)/);
});

test('the sync label names who is really there', () => {
  const { musicSyncLabel } = ux();
  assert.equal(musicSyncLabel([], 'synced'), 'Solo Session');
  assert.equal(musicSyncLabel(['Asha'], 'synced'), 'In sync with Asha');
  assert.equal(musicSyncLabel(['Asha', 'Dev'], 'synced'), 'In sync with the group');
  assert.equal(musicSyncLabel(['Asha', 'Dev'], 'syncing'), 'Syncing with the group...');
  assert.equal(musicSyncLabel(['Asha'], 'error'), 'Not in sync');
  assert.equal(musicSyncLabel(['Asha'], 'idle'), 'Connected to Asha', 'a finished song is not a fault');
  assert.doesNotMatch(tab, /'Riya'/, 'no demo name in the real app');
});

test('a song is credited to the driver who picked it, or to nobody', () => {
  const { addedByLabel } = ux();
  const others = [{ userId: 'b', displayName: 'Asha' }, { userId: 'c', displayName: 'Dev' }];
  assert.equal(addedByLabel('me', 'me', others), 'Added by You');
  assert.equal(addedByLabel('c', 'me', others), 'Added by Dev');
  assert.equal(addedByLabel('gone', 'me', others), null);
  assert.equal(addedByLabel(undefined, 'me', others), null);
  assert.match(ctx, /addedByUserId: String\(sourceUserId\)/);
});

test('music control passes to a driver who is there, not to an offline one', () => {
  const { handoverSuccessor } = loadGraph('frontend/src/services/music/groupSync.ts', { pkgRoot: 'frontend' });
  const now = 1_000_000;
  const at = (userId, ageMs) => ({ userId, lastFixAt: ageMs === null ? null : now - ageMs });
  assert.equal(handoverSuccessor([at('me', 0), at('b', 600_000), at('c', 4_000)], 'me', now), 'c');
  assert.equal(handoverSuccessor([at('me', 0), at('b', 600_000), at('c', null)], 'me', now), 'b', 'nobody fresh: join order');
  assert.equal(handoverSuccessor([at('me', 0)], 'me', now), null);
  assert.match(ctx, /handoverSuccessor\(/);
});

test('one driver stopping navigation does not withdraw another driver\'s invite', () => {
  assert.match(ctx, /navInvite\?\.fromUserId === action\.payload/);
  const stopped = ctx.slice(ctx.indexOf("event: 'navigation_stopped' }"));
  assert.match(stopped.slice(0, 600), /type: 'WITHDRAW_NAV_INVITE', payload: payload\.sourceUserId/);
  const started = ctx.slice(ctx.indexOf("event: 'navigation_started' }"));
  assert.match(started.slice(0, 600), /rosterNameFor\(payload\.sourceUserId/);
});

test('cancelling a Spotify reconnect keeps the login that worked', () => {
  const start = tab.indexOf('const handleConnectSpotify');
  const body = tab.slice(start, tab.indexOf('await connectSpotify()', start));
  assert.doesNotMatch(body, /clearSpotifyTokens/);
});
