const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

test('Incident Hardening Contracts (PR #19)', async (t) => {
  await t.test('1. Mock location: flag is threaded end-to-end, never written to Supabase', () => {
    const loc = readSrc('frontend/src/services/locationService.ts');
    assert.ok(loc.includes('mocked?: boolean'), 'RichCoords carries the mocked flag');
    assert.ok(loc.includes('mocked: location.mocked'), 'watcher fix passes location.mocked through');
    assert.ok(loc.includes('mocked: loc.mocked'), 'one-shot fix passes loc.mocked through');

    // Every location_update broadcast payload carries the flag
    // (foreground watcher, one-shot emit, background task).
    const broadcastPayloads = loc.split("event: 'location_update'").slice(1);
    assert.ok(broadcastPayloads.length >= 3, 'at least three location_update sends exist');
    for (const chunk of broadcastPayloads) {
      const payloadBlock = chunk.slice(0, chunk.indexOf('})'));
      assert.ok(payloadBlock.includes('mocked:'), 'location_update payload includes mocked');
    }

    // The durable session_locations rows must NOT gain a mocked field —
    // the table has no such column and PostgREST would reject the write.
    const upsertIdx = [];
    let from = 0;
    while (true) {
      const i = loc.indexOf(".from('session_locations').upsert", from);
      if (i === -1) break;
      upsertIdx.push(i);
      from = i + 1;
    }
    // PR #22 consolidated the foreground + background write sites
    // into one shared writer (persistSessionLocation, single retry),
    // so exactly one raw upsert remains — the per-site mocked check
    // below still applies to it.
    assert.ok(upsertIdx.length >= 1, 'session_locations upserts exist');
    for (const i of upsertIdx) {
      const block = loc.slice(i, i + 320);
      assert.ok(!block.includes('mocked'), 'no mocked field in any session_locations write');
    }

    const ctx = readSrc('frontend/src/context/AppContext.tsx');
    assert.ok(ctx.includes("mocked === true"), 'partner handler reads payload.mocked strictly');
    assert.ok(ctx.includes('locationMocked'), 'partner state carries locationMocked');

    const drive = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
    assert.ok(drive.includes('Test location'), 'partner card shows the neutral Test location chip');
    assert.ok(drive.includes('partner?.locationMocked'), 'chip is gated on the partner mock flag');
  });

  await t.test('2. StatusSheet: decluttered, vibes first, keyboard lift preserved', () => {
    const sheet = readSrc('frontend/src/components/StatusSheet.tsx');
    assert.ok(!sheet.includes('QUICK_EMOJIS'), 'emoji picker row is gone');
    assert.ok(!sheet.includes('toastBanner'), 'toast banner is gone');
    assert.ok(!sheet.includes('tileEmoji'), 'tiles no longer render the raw emoji');
    // No scrolling was right for two drivers. Group chips (Phase 3B)
    // made the content taller than the space above the keyboard, so
    // chips and tiles may scroll; the note row must stay outside.
    assert.ok(sheet.indexOf('</ScrollView>') < sheet.indexOf('styles.noteRow,'), 'note row is pinned, never scrolled');
    assert.ok(!sheet.includes('charCount'), 'char count is gone');
    assert.ok(sheet.includes('Send a vibe'), 'header title is Send a vibe');
    assert.ok(sheet.includes('`To ${partnerName}`'), 'default subtitle is To {partnerName}');
    // PR #34 supersedes the subtitle confirmation: the sheet now
    // closes immediately on send (confirmation is the drive
    // screen's "You" overlay), so no sent-toast state remains.
    assert.ok(!sheet.includes('sentToast'), 'subtitle sent-confirmation is gone (PR #34)');
    assert.ok(!sheet.includes('setTimeout'), 'no delayed close after send (PR #34)');
    assert.ok(sheet.includes("NOTE_EMOJI = '💬'"), 'custom notes send with the fixed balloon emoji');
    assert.ok(sheet.includes('onSendVibe(item.emoji, item.label, targetUserId)'), 'vibe send semantics preserved (Phase 3B target)');
    assert.ok(sheet.includes('paddingBottom: keyboardHeight'), 'measured keyboard lift preserved');
    assert.ok(sheet.includes('useKeyboardHeight'), 'keyboard height hook preserved');
    assert.ok(sheet.includes('hardwareBackPress'), 'Android back dismiss preserved');
    assert.ok(sheet.includes('VIBE_TINTS'), 'per-vibe tints drive the tile icon pills');
    assert.ok(sheet.includes('maxLength={80}'), 'note length cap preserved');
    assert.ok(sheet.includes('returnKeyType="send"'), 'note return-key send preserved');
    // Vibes render before the custom note row.
    assert.ok(
      sheet.indexOf('STATUS_TILES.map') < sheet.indexOf('noteRow'),
      'vibes section comes before the custom note row'
    );
  });

  await t.test('3. DriveMap: partner route, partner press, style override', () => {
    const map = readSrc('frontend/src/components/DriveMap.tsx');
    assert.ok(map.includes('partnerRouteGeometry'), 'partner route prop exists');
    assert.ok(map.includes('onPartnerPress'), 'partner press prop exists');
    assert.ok(map.includes('mapStyleUrl'), 'map style override prop exists');
    assert.ok(map.includes('mapStyleUrl ??'), 'style falls back to the theme default');
    assert.ok(map.includes('id="partner-route-source"'), 'partner route source is rendered');
    assert.ok(map.includes("'line-dasharray': [1.5, 1.5]"), 'partner route is dashed');
    // Phase 2: their-route takes the selected member's colour; mint default keeps 2-driver identical.
    assert.ok(map.includes("'line-color': partnerRouteColor ?? '#2DD4A7'"), 'partner route is mint by default');
    assert.ok(
      map.indexOf('partner-route-source') < map.indexOf('road-route-source'),
      'partner route renders before the main road route'
    );
    assert.ok(map.includes('onPress={onPartnerPress}'), 'partner puck is tappable');
  });

  await t.test('4. ActiveDriveScreen: taller map, partner-route fetch, style filter', () => {
    const drive = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
    const box = drive.slice(drive.indexOf('driveMapBox:'));
    assert.ok(/height: driveMapHeight\(windowHeight\)/.test(drive) && /Math\.min\(416, /.test(readSrc('frontend/src/utils/driveScreenFormat.ts')), 'map container 416 tall (PR #39)');
    assert.ok(box.length > 0, 'driveMapBox style exists');
    // PR #33: the fetch moved into usePartnerRoute (one lifecycle).
    const hook = readSrc('frontend/src/hooks/usePartnerRoute.ts');
    assert.ok(hook.includes("purpose: 'partner'"), 'partner route fetched with its own purpose');
    assert.ok(hook.includes("partnerPoint: 'origin'"), 'partner origin marked for rounding');
    assert.ok(drive.includes('fetchDrivingRoute('), 'routing service is used');
    // PR #32: style state moved into the shared useMapStyle hook
    // (MapActionBar) so the destination preview shares the pick.
    const actionBar = readSrc('frontend/src/components/MapActionBar.tsx');
    assert.ok(drive.includes('useMapStyle(isDark)'), 'screen uses the shared map-style hook');
    assert.ok(actionBar.includes("'pd.mapStyle.v1'"), 'map style pick persists under pd.mapStyle.v1');
    assert.ok(
      actionBar.includes('https://tiles.openfreemap.org/styles/${activeMapStyle.id}'),
      'style URL is built from the picked style id'
    );
    assert.ok(drive.includes('Set a destination first to see'), 'no-destination tap explains itself');
    const partnerUtil = readSrc('frontend/src/utils/partnerRoute.ts');
    assert.ok(partnerUtil.includes("${name}'s route ·"), 'overlay chip names the partner route with stats (PR #33 chip builder)');
    for (const id of ['dark', 'liberty', 'positron', 'bright']) {
      assert.ok(actionBar.includes(`id: '${id}'`), `style option ${id} exists`);
    }
  });

  await t.test('5. Pending invite: parked in state, late-join handlers registered', () => {
    const ctx = readSrc('frontend/src/context/AppContext.tsx');
    assert.ok(ctx.includes('pendingInvite'), 'music state carries pendingInvite');
    assert.ok(ctx.includes("'SET_PENDING_INVITE'"), 'SET_PENDING_INVITE action exists');
    assert.ok(ctx.includes('case \'SET_PENDING_INVITE\''), 'reducer handles SET_PENDING_INVITE');
    assert.ok(ctx.includes('registerPendingInviteHandlers'), 'provider registers invite handlers');
    assert.ok(ctx.includes('export function acceptPendingMusicInvite'), 'accept helper is exported');
    assert.ok(ctx.includes('export function dismissPendingMusicInvite'), 'dismiss helper is exported');
    assert.ok(ctx.includes('pendingAcceptRef'), 'live accept closure is held in a ref');
    assert.ok(ctx.includes('pendingAcceptRef.current = executeAccept'), 'manual path stores executeAccept');
    // The always-allow path must never park an invite.
    const inviteHandler = ctx.slice(ctx.indexOf("event: 'music_invite'"), ctx.indexOf("event: 'music_ready'"));
    const alwaysAllowBlock = inviteHandler.slice(
      inviteHandler.indexOf('alwaysAllowForSender('),
      inviteHandler.indexOf('pendingAcceptRef.current = executeAccept')
    );
    assert.ok(
      !alwaysAllowBlock.includes("type: 'SET_PENDING_INVITE', payload: {"),
      'always-allow path never sets a pending invite'
    );
  });

  await t.test('6. MusicTab: join card, play-now escape, 8s timeout with honest copy', () => {
    const tab = readSrc('frontend/src/components/MusicTab.tsx');
    assert.ok(tab.includes('music.pendingInvite'), 'join card renders from pendingInvite state');
    assert.ok(tab.includes('acceptPendingMusicInvite()'), 'join card JOIN accepts the invite');
    assert.ok(tab.includes('dismissPendingMusicInvite()'), 'join card dismiss clears the invite');
    assert.ok(tab.includes('is playing'), 'join card names who is playing');
    assert.ok(tab.includes('startSoloFromInviteRef'), 'solo-start is reachable outside the timeout');
    assert.ok(tab.includes('Play now'), 'player card offers Play now while syncing');
    assert.ok(tab.includes('}, 8000);'), 'invite timeout is 8s');
    assert.ok(!tab.includes('They can join in from the next track'), 'old dead-end copy is gone');
    assert.ok(
      tab.includes('can still join in from their Music tab'),
      'timeout toast promises the (real) late-join path'
    );
  });

  await t.test('7. Spotify: Development Mode subtitle + empty top-tracks handling', () => {
    const tab = readSrc('frontend/src/components/MusicTab.tsx');
    assert.ok(
      tab.includes('Plan hidden by Spotify in Development Mode'),
      'loaded-profile/no-product case names Development Mode'
    );
    assert.ok(
      tab.includes('No top tracks yet on this account — search to play something'),
      'empty top tracks render a neutral empty state'
    );
    assert.ok(tab.includes('emptyNote'), 'empty state is separate from the error banner state');

    const tracks = readSrc('frontend/src/services/music/defaultTracks.ts');
    const medium = tracks.indexOf('medium_term');
    const long = tracks.indexOf('long_term');
    const short = tracks.indexOf('short_term');
    assert.ok(medium !== -1 && long !== -1 && short !== -1, 'all three time ranges are attempted');
    assert.ok(medium < long && long < short, 'fallback order is medium → long → short');
    assert.ok(tracks.includes("kind: 'forbidden'"), 'forbidden path is intact');
    assert.ok(tracks.includes('[spotify] /me/top/tracks 403 with scope present:'), '403 logging is intact');
    assert.ok(tracks.includes("return { kind: 'ok', songs: [] }"), 'all-empty resolves as an empty ok');
  });
});
