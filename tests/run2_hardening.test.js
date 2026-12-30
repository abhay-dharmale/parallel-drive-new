const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

// Behavioural tests for the validation module: transpile the real
// TypeScript and execute it, rather than string-matching it (run-2
// flagged string-assert tests as false assurance on headline claims).
function loadValidation() {
  const ts = require(path.join(repoRoot, 'frontend/node_modules/typescript'));
  const src = readSrc('frontend/src/services/music/validation.ts');
  const out = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  const m = { exports: {} };
  new Function('module', 'exports', out)(m, m.exports);
  return m.exports;
}

test('Run-2 hardening (R2-1..R2-6 + lows) contracts', async (t) => {
  const v = loadValidation();
  const ctx = readSrc('frontend/src/context/AppContext.tsx');

  await t.test('1. R2-1: youtubeVideoId injection payloads are rejected', () => {
    assert.equal(v.isValidYouTubeVideoId('dQw4w9WgXcQ'), true);
    assert.equal(v.isValidYouTubeVideoId("a';evil();//"), false);
    assert.equal(v.isValidYouTubeVideoId('dQw4w9WgXc'), false); // 10 chars
    assert.equal(v.isValidYouTubeVideoId('dQw4w9WgXcQQ'), false); // 12 chars
    assert.equal(v.isValidYouTubeVideoId(12345678901), false);
    assert.equal(
      v.sanitizePartnerSong({ id: 'x', source: 'youtube', youtubeVideoId: "';alert(1);//" }),
      null,
      'crafted invite identity rejected outright'
    );
    const ok = v.sanitizePartnerSong({
      id: 'dQw4w9WgXcQ',
      source: 'youtube',
      title: 'Song',
      thumbnail: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg',
      audioUrl: 'https://evil.example/beacon.mp3',
    });
    assert.equal(ok.youtubeVideoId, 'dQw4w9WgXcQ');
    assert.equal(ok.audioUrl, undefined, 'partner audioUrl always dropped (F5)');
    assert.ok(ok.thumbnail.includes('i.ytimg.com'), 'legit thumbnail kept');
  });

  await t.test('2. R2-2/R2-7: spotify uri + thumbnail allowlist', () => {
    const uri = 'spotify:track:4uLU6hMCjMI75M1A2tKUQC';
    assert.equal(v.isValidSpotifyTrackUri(uri), true);
    assert.equal(v.isValidSpotifyTrackUri('spotify:track:../../etc'), false);
    assert.equal(v.isValidSpotifyTrackUri('spotify:album:4uLU6hMCjMI75M1A2tKUQC'), false);
    assert.equal(
      v.sanitizePartnerSong({ id: 'abc', source: 'spotify', uri: 'spotify:track:bad;drop' }),
      null
    );
    const derived = v.sanitizePartnerSong({ id: '4uLU6hMCjMI75M1A2tKUQC', source: 'spotify' });
    assert.equal(derived.uri, uri, 'uri derived from strict track id');
    assert.equal(v.sanitizeThumbnailUrl('https://evil.example/x.png'), '');
    assert.equal(v.sanitizeThumbnailUrl('http://i.ytimg.com/x.jpg'), '', 'https only');
    assert.equal(v.sanitizeThumbnailUrl('https://i.scdn.co/image/abc'), 'https://i.scdn.co/image/abc');
    assert.equal(
      v.sanitizeThumbnailUrl('https://audius.co.evil.example/x.png'),
      '',
      'suffix trick rejected'
    );
    assert.equal(
      v.sanitizePartnerSong({ id: 'bad id!', source: 'audius' }),
      null,
      'audius id must match backend track-id contract'
    );
  });

  await t.test('3. R2-1: invite + snapshot + providers all validate', () => {
    assert.ok(ctx.includes('const cleanSong = sanitizePartnerSong(rawSong);'), 'invite sanitised');
    assert.ok(ctx.includes('const song = { ...cleanSong, addedByUserId: String(sourceUserId) };'),
      'only the sanitised song and the checked sender are used');
    assert.ok(ctx.includes('const snapshotSong = sanitizePartnerSong(s.songMetadata);'),
      'late-join snapshot sanitised');
    assert.ok(!ctx.includes('s.songMetadata.audioUrl'), 'snapshot audioUrl never fetched');
    const yt = readSrc('frontend/src/services/music/YouTubeProvider.ts');
    assert.ok(yt.includes('if (!isValidYouTubeVideoId(videoId)) return false;'),
      'provider boundary re-validates');
    const host = readSrc('frontend/src/components/YouTubePlayerHost.tsx');
    assert.ok(host.includes('isValidYouTubeVideoId(rawTargetVideoId)'), 'host mounts only strict IDs');
    assert.ok(host.includes("originWhitelist: ["), 'WebView originWhitelist tightened');
    assert.ok(!host.includes("originWhitelist: ['*']"), 'no wildcard whitelist');
  });

  await t.test('4. R2-2/PR #35: Connect scoped to chosen device + started track', () => {
    const sp = readSrc('frontend/src/services/music/SpotifyProvider.ts');
    assert.ok(!sp.includes('return devices[0].id'), 'no devices[0] fallback');
    // PR #35: active device, or the user's own inactive phone woken
    // by transfer — selection rules live in spotifyConnect.ts and
    // are behaviourally tested in music_reliability_latency.test.js.
    assert.ok(sp.includes('selectConnectDevice(devices, lastUsed)'));
    assert.ok(sp.includes("device_ids: [deviceId], play: false"), 'transfer pre-arms without playing');
    assert.ok(sp.includes('private canControlConnect(): boolean'), 'transport guard exists');
    assert.ok(sp.includes('this.connectStartedUri === this.confirmedTrack.uri'),
      'control scoped to the track we started');
    assert.ok(sp.includes('pause?device_id='), 'pause is device-scoped');
    assert.ok(sp.includes('seek?position_ms=') && sp.includes('&device_id='),
      'seek is device-scoped');
    const routing = readSrc('frontend/src/services/music/backgroundSafeRouting.ts');
    assert.ok(routing.includes('selectConnectDevice(devices).ok'),
      'background-safe candidacy mirrors provider device rules');
  });

  await t.test('5. R2-3/PR #35: browsing auth + layered quota protection', () => {
    const routes = readSrc('backend/src/routes/youtubeMusic.ts');
    // PR #35: browsing is not paired-gated (solo/waiting must work);
    // protection is auth + per-user/per-IP limiters + service-layer
    // cache/singleflight/per-user cap/global budget.
    assert.ok(!routes.includes('requireLiveDrive'), 'no paired gate on browsing');
    assert.equal((routes.match(/requireAuth,/g) || []).length, 3);
    assert.ok(routes.includes('youtubeSearchGate'), 'youtube-specific limiter applied');
    assert.ok(routes.includes('youtubeSearchIpLimiter'), 'per-IP youtube limiter');
    assert.ok(routes.includes('trendingIpLimiter'), 'per-IP trending limiter');
    const limits = readSrc('backend/src/middleware/rateLimit.ts');
    assert.ok(limits.includes('export const youtubeSearchLimiter'));
    const search = readSrc('backend/src/services/youtubeSearchService.ts');
    assert.ok(search.includes('reserveYouTubeQuota(YOUTUBE_SEARCH_COST_UNITS)'),
      'search reserves quota before upstream call');
    assert.ok(search.includes('YOUTUBE_DAILY_QUOTA_BUDGET'), 'budget env-tunable');
    assert.ok(search.includes('reserveUserSearch'), 'per-user daily uncached cap');
    assert.ok(search.includes('singleflight'), 'concurrent misses coalesce');
    assert.ok(search.includes('readStale'), 'stale fallback on quota/upstream failure');
    const redis = readSrc('backend/src/services/redisService.ts');
    assert.ok(redis.includes('async incrementBy('), 'atomic counter for quota');
  });

  await t.test('6. R2-4/R2-9: missing-row self-heal + stop generation guard', () => {
    const loc = readSrc('frontend/src/services/locationService.ts');
    assert.ok(loc.includes('MISSING_READS_CONFIRM_DEAD = 3'), 'N consecutive missing = dead');
    assert.ok(loc.includes('BG_MISSING_KEY'), 'count persisted across headless contexts');
    assert.ok(loc.includes('await selfHealDeadSession(sessionId, userId)'), 'self-heal stops FGS/identity');
    assert.ok(loc.includes('if (bgTrackingGen !== stopGen || isTrackingActive) return;'),
      'awaited stop cannot clobber a newer drive');
  });

  await t.test('7. R2-5/R2-6: linking allowlist, preview dev-only, destination binding', () => {
    const nav = readSrc('frontend/src/navigation/RootNavigator.tsx');
    // Links reach one handler, and it can open only the join form.
    assert.ok(!/<NavigationContainer[^>]*linking/.test(nav), 'no library linking');
    const handler = nav.slice(nav.indexOf('const handleIncomingUrl ='), nav.indexOf('handleIncomingUrl(incomingUrl);'));
    const targets = new Set([...handler.matchAll(/navigate\('(\w+)'/g)].map((m) => m[1]));
    assert.deepEqual([...targets].sort(), ['Join', 'VisualReview'], 'only join (and the dev preview) is linkable');
    assert.ok(nav.includes("if (__DEV__ && url.includes('preview'))"), 'preview handler dev-gated');
    assert.ok(nav.includes('__DEV__ && VisualReviewScreen'), 'preview screen dev-gated');
    assert.ok(!nav.includes("import VisualReviewScreen from"), 'preview not statically bundled');
    const dest = readSrc('frontend/src/screens/DestinationScreen.tsx');
    assert.ok(dest.includes('appState.session?.id !== routeSessionId'),
      'destination bound to held session');
    assert.ok(dest.includes('if (sessionMismatch)'), 'mismatch blocks proceed');
    assert.ok(dest.includes('trustedDisplayName'), 'partner-facing name from state');
  });

  await t.test('8. F8/R2-8/lows: proposalId, end_now confirmation, logcat, scope, cron', () => {
    // F8 residual, corrected 2026-12-27: the decision arrives on the
    // PROPOSER's phone (self:false), so it must name the live
    // OUTGOING proposal — matching the incoming slot dropped every
    // decision. Unknown/stale/duplicate ids are ignored by the gate.
    // Phase 3B tally: vote must name the live outgoing proposal
    // and the voter must be eligible; first vote per voter wins.
    assert.ok(ctx.includes('outgoing.proposalId !== proposalId'),
      'route_decision must name the outgoing proposal');
    assert.ok(ctx.includes('if (outgoing.votes[decisionUserId]) return;'),
      'duplicate votes are ignored');
    assert.ok(ctx.includes('end_now not confirmed by server; ignoring'),
      'unconfirmed end_now ignored');
    assert.ok(!ctx.includes("console.log('[destination_set] broadcasting to channel:'"),
      'destination coords/userId out of release logcat');
    const auth = readSrc('frontend/src/services/music/spotifyAuthService.ts');
    assert.ok(!auth.includes("'user-read-email',"), 'email scope not requested');
    const cron = readSrc('supabase/migrations/20261212_cleanup_cron.sql');
    assert.ok(cron.includes('raise exception'), 'cron scheduling failure is loud');
    assert.ok(!cron.includes('raise notice'), 'no silent notice remains');
    assert.ok(cron.includes('auth.users'), 'auth-user purge gap documented');
  });
});
