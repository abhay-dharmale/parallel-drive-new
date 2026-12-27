// Parallel Drive — Background-Safe Music Routing Contracts (PR #23)
// ==================================================================
// WHY these contracts exist: the 2026-12-09 background audit proved
// YouTube playback dies when the app is minimised on aggressive OEMs
// (ColorOS) because the WebView renderer has no foreground-service
// protection — neither our code nor react-native-webview pauses it.
// The two paths that demonstrably survive backgrounding are native
// Audius and true Spotify Connect. These tests pin the automatic
// migration onto those paths: the trigger (AppState background, 2s
// debounce, playing-only, fragile-path-only, once per track per
// backgrounding), the safe-path resolution order, the migration
// invite's extra fields (and that a NORMAL invite is byte-identical
// to before), receiver auto-accept with its strict identity guard,
// no switch-back on foreground, the override clearing points, and
// the player's subtle label.
//
// Source-contract tests, matching the repo's existing style.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const FRONTEND = path.join(__dirname, '..', 'frontend', 'src');
const readSrc = (rel) => fs.readFileSync(path.join(FRONTEND, rel), 'utf8');

const ctx = readSrc('context/AppContext.tsx');
const musicTab = readSrc('components/MusicTab.tsx');
const routing = readSrc('services/music/backgroundSafeRouting.ts');

const count = (haystack, needle) => haystack.split(needle).length - 1;

describe('Background-Safe Music Routing Contracts (PR #23)', () => {
  test('1. Trigger: AppState background, 2s debounce, cancelled on return to active', () => {
    // A dedicated listener (separate from PR #21's foreground
    // recovery listener) drives the migration.
    assert.ok(ctx.includes('void runBackgroundMigration(backgroundedAt);'));
    assert.ok(ctx.includes('migrationDebounceRef.current = setTimeout(() => {'));
    assert.ok(ctx.includes('}, 2000);'), 'the debounce is exactly 2 seconds');
    // Returning to the foreground cancels a pending migration.
    const activeBranch = ctx.indexOf("} else if (nextState === 'active') {");
    assert.ok(activeBranch > 0);
    const afterActive = ctx.slice(activeBranch, activeBranch + 600);
    assert.ok(afterActive.includes('clearTimeout(migrationDebounceRef.current)'));
    // Belt-and-braces: even if the timer fires, a foregrounded app
    // does not migrate.
    assert.ok(ctx.includes("if (RNAppState.currentState === 'active') return;"));
  });

  test('2. Trigger conditions: playing only, fragile path only, once per track per backgrounding', () => {
    // Playing only — a paused track is never "rescued" into playing.
    assert.ok(ctx.includes('if (!song || !music.isPlaying) return;'));
    // Fragile path only — already-safe playback never migrates.
    assert.ok(ctx.includes("getEffectivePlaybackPath() !== 'youtube-webview'"));
    assert.ok(ctx.includes('if (music.pathOverride?.songId === song.id) return;'));
    // Once per (track, backgrounding): the attempt ref records both.
    assert.ok(ctx.includes('migrationAttemptRef.current = { songId: song.id, backgroundedAt };'));
    assert.ok(ctx.includes('lastAttempt.backgroundedAt === backgroundedAt'));
    // The position is captured from the fragile player BEFORE any
    // prepare replaces it — that position is the continuity.
    const posIdx = ctx.indexOf('const positionMs = await audioService.getPosition()');
    const migrateIdx = ctx.indexOf('await migrateSoloToSafePath(song, positionMs, capturedAtMs)');
    assert.ok(posIdx > 0 && migrateIdx > posIdx);
  });

  test('3. Effective path helper: the three paths, read off the active track', () => {
    assert.ok(routing.includes('export function getEffectivePlaybackPath(): PlaybackPath | null'));
    assert.ok(routing.includes("if (active.source === 'youtube') return 'youtube-webview';"));
    assert.ok(routing.includes("if (active.source === 'spotify') return 'spotify-connect';"));
    assert.ok(routing.includes("return 'audius-native';"));
  });

  test('4. Resolution order: Connect preferred over Audius for Spotify picks; Audius only for YouTube picks', () => {
    const body = routing.slice(routing.indexOf('export async function resolveBackgroundSafeCandidates'));
    // PR #35: resolvers run in PARALLEL (migration gap), preference
    // order is preserved in the candidate list construction.
    assert.ok(body.includes('Promise.all'), 'candidates resolve in parallel');
    const connectPush = body.indexOf('candidates.push(connect)');
    const audiusPush = body.indexOf('candidates.push(audius)');
    assert.ok(connectPush > 0 && audiusPush > connectPush, 'Connect candidate preferred');
    // The Connect candidate is gated on the pick actually being a
    // Spotify pick — a YouTube pick never gets one.
    assert.ok(body.includes('isSpotifyPick(song)'));
    // No safe path = empty candidate list, and callers treat that as
    // "leave the player alone".
    assert.ok(body.includes('return candidates;'));
  });

  test('5. Connect candidacy is non-destructive and reuses the provider rules', () => {
    // All four gates must pass BEFORE anything is prepared, because
    // preparing would unload the playing WebView track.
    assert.ok(routing.includes('await isSpotifyConnected()'));
    assert.ok(routing.includes('await getValidSpotifyAccessToken()'));
    assert.ok(routing.includes("stored?.product === 'free' || stored?.product === 'open'"));
    assert.ok(routing.includes("spotifyApiFetch('/me/player/devices')"));
    // The force-Connect shape: a spotify track carrying the URI but
    // NO stream URL and NO YouTube id is what routes SpotifyProvider
    // into its Connect mode.
    assert.ok(routing.includes('const uri = spotifyUriFor(song);'), 'Connect URI validated (R2-2)');
    assert.ok(
      routing.includes('selectConnectDevice(devices).ok'),
      'candidacy = active device or wakeable own phone, never an idle speaker (R2-2/PR #35)'
    );
    const connectBody = routing.slice(
      routing.indexOf('async function resolveConnectCandidate'),
      routing.indexOf('async function resolveAudiusCandidate')
    );
    assert.ok(connectBody.includes('Deliberately NO audioUrl and NO youtubeVideoId'));
    assert.ok(!connectBody.includes('audioUrl: song'), 'Connect candidate assigns no audioUrl');
    assert.ok(!connectBody.includes('youtubeVideoId: song'), 'Connect candidate assigns no youtubeVideoId');
  });

  test('6. Audius match: backend search, ~10s duration preference, identity preserved', () => {
    assert.ok(routing.includes('&source=audius'), 'search goes through the backend whitelist');
    assert.ok(routing.includes('DURATION_MATCH_WINDOW_SECS = 10'));
    assert.ok(routing.includes('const delta = Math.abs(d - originalDuration);'));
    assert.ok(routing.includes('delta <= DURATION_MATCH_WINDOW_SECS'));
    // Identity rule: safe copies keep the pick's id (the handshake
    // and status callbacks key off it) in BOTH candidates.
    assert.ok(count(routing, 'id: song.id') >= 2);
    // The Audius candidate resolves a real stream URL via the play
    // endpoint rather than trusting the search payload.
    assert.ok(routing.includes('/api/music/play/'));
  });

  test('7. Migration invite: flags spread in only when set; normal invite unchanged', () => {
    // The flags exist only behind the options argument.
    assert.ok(ctx.includes("...(options?.pathSwitch ? { pathSwitch: true } : null)"));
    assert.ok(ctx.includes("...(options?.forcedSafePath ? { forcedSafePath: true } : null)"));
    // The normal invite payload fields are all still there, in the
    // same shape older builds send and receive.
    const inviteFn = ctx.slice(ctx.indexOf('export function broadcastMusicInvite'));
    for (const field of [
      'eventId: actualEventId',
      'eventSeq: eventSeq ?? 1',
      'songId: song.id',
      'audioUrl: song.audioUrl',
      'sourceUserId: userId',
      'positionMs',
      'serverTimestamp: Date.now() + clockOffsetMs',
    ]) {
      assert.ok(inviteFn.includes(field), `normal invite field intact: ${field}`);
    }
    // Phase 3A: migration is targeted/local — no group re-invite
    // is sent anymore; the receiver path above remains only so an
    // old build's paired migration still lands safely.
    assert.ok(!ctx.includes('initiatePairedMigration'));
    assert.ok(ctx.includes("event: 'music_authority_handover'"));
  });

  test('8. Receiver: pathSwitch auto-accepts with a strict song-identity guard', () => {
    // Both flags are required; anything less is a normal invite.
    assert.ok(ctx.includes('const isPathSwitch = pathSwitch === true && forcedSafePath === true;'));
    // The guard: only the currently playing song qualifies.
    const autoIdx = ctx.indexOf('if (isPathSwitch && musicRef.current.currentSong?.id === song.id) {');
    assert.ok(autoIdx > 0);
    assert.ok(ctx.includes('await executeAccept({ forcedSafePath: true });'));
    // The shortcut runs BEFORE Always-Allow and before any parking —
    // a migration never becomes a pending invite or a prompt.
    const allowIdx = ctx.indexOf('alwaysAllowForSender(');
    assert.ok(allowIdx > autoIdx, 'pathSwitch auto-accept precedes the alwaysAllow path');
  });

  test('9. Receiver safe accept: own safe copy, standard ready, graceful fall-through', () => {
    assert.ok(ctx.includes('if (opts?.forcedSafePath) {'));
    // The receiver resolves its OWN candidates and reports the
    // standard music_ready for the event.
    const branch = ctx.slice(ctx.indexOf('if (opts?.forcedSafePath) {'));
    assert.ok(branch.includes('resolveBackgroundSafeCandidates(song)'));
    assert.ok(branch.includes("event: 'music_ready'"));
    assert.ok(branch.includes("type: 'SET_PATH_OVERRIDE'"));
    // No safe copy here is NOT an error: the normal resolution runs
    // and the device stays in the sync via ticks.
    assert.ok(ctx.includes('fall through to the normal resolution below'));
    // Across the whole context, music_ready is now sent from both
    // the normal accept and the safe accept.
    assert.ok(count(ctx, "event: 'music_ready'") >= 2);
  });

  test('10. Continuity: targeted migration rejoins at group position', () => {
    // Position + capture instant taken before any prepare…
    assert.ok(ctx.includes('const capturedAtMs = Date.now();'));
    assert.ok(ctx.includes('await migrateSoloToSafePath(song, positionMs, capturedAtMs)'));
    // …and elapsed prepare time is added so the safe copy starts
    // where the group is now, not where it was at capture.
    assert.ok(ctx.includes('positionMs + elapsedMs'));
    // Legacy paired-migration stash consumption remains for old
    // builds whose migration invite still arrives pathSwitch.
    assert.ok(ctx.includes('migrationStash.eventId === eventId'));
    assert.ok(ctx.includes('? migrationStash.positionMs'));
  });

  test('11. No switch-back; override clears on selection, track end, and session end', () => {
    assert.ok(ctx.includes('NO switch-back'), 'the no-switch-back rule is documented at the listener');
    // Session end: the override lives in initialMusic, so
    // CLEAR_SESSION wipes it with the rest of the music slice.
    assert.ok(ctx.includes('pathOverride: null,'));
    // Song change: the reducer keeps the override only while the
    // SAME song stays current (the migration handshake re-dispatches
    // the same song); a different song drops it.
    assert.ok(ctx.includes('state.music.pathOverride.songId === action.payload.id'));
    // User selection clears it explicitly (covers same-song
    // re-taps) and track end clears it from both status callbacks.
    assert.ok(count(musicTab, "dispatch({ type: 'SET_PATH_OVERRIDE', payload: null });") >= 2);
    assert.ok(ctx.includes("dispatch({ type: 'SET_PATH_OVERRIDE', payload: null });"));
  });

  test('12. Player label: one subtle line, only while the override is active', () => {
    assert.ok(musicTab.includes('Background-safe version · {music.pathOverride.label}'));
    assert.ok(musicTab.includes('music.pathOverride.songId === currentSong.id'));
    assert.ok(musicTab.includes('pathOverrideText: {'));
    // The labels name the safe provider the copy actually plays on.
    assert.ok(routing.includes("label: 'Spotify Connect'"));
    assert.ok(routing.includes("label: 'Audius'"));
  });

  test('13. No-safe-path notice is deferred to the next foreground', () => {
    // Stashed at migration time…
    assert.ok(ctx.includes('pendingSafePathNoticeRef.current = song.id;'));
    // …and fired from the AppState 'active' branch, once, only if
    // the song is still current.
    assert.ok(ctx.includes("title: 'No Background-Safe Version'"));
    assert.ok(ctx.includes('This track has no background-safe version'));
  });
});
