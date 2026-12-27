const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');
const ts = require(path.join(repoRoot, 'frontend/node_modules/typescript'));

function loadModule(rel) {
  const src = readSrc(rel);
  const out = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const m = { exports: {} };
  new Function('module', 'exports', 'require', out)(m, m.exports, () => {
    throw new Error(`unstubbed import in ${rel}`);
  });
  return m.exports;
}

const TG = loadModule('frontend/src/utils/tapGuard.ts');

// ── Guard semantics (behavioural) ────────────────────────────────
test('tapGuard: in-flight acquire blocks duplicates until release', () => {
  const g = TG.createTapGuard();
  assert.equal(g.tryAcquire('create', 1000), true, 'first tap proceeds');
  assert.equal(g.tryAcquire('create', 1001), false, 'double-tap blocked');
  assert.equal(g.tryAcquire('create', 999999), false, 'in-flight never expires on its own');
  assert.equal(g.isBusy('create', 1001), true);
  g.release('create');
  assert.equal(g.isBusy('create', 1002), false);
  assert.equal(g.tryAcquire('create', 1003), true, 'retry after failure/release works');
});

test('tapGuard: cooldown blocks the undo tap, then allows deliberate reuse', () => {
  const g = TG.createTapGuard();
  assert.equal(g.tryAcquire('partner-mode', 0, 700), true, 'enter meet');
  assert.equal(g.tryAcquire('partner-mode', 120, 700), false, 'double-tap cannot exit meet');
  assert.equal(g.tryAcquire('partner-mode', 699, 700), false);
  assert.equal(g.tryAcquire('partner-mode', 700, 700), true, 'deliberate exit after window');
  // Layers cycling: deliberate taps >220ms apart keep cycling.
  const layers = TG.createTapGuard();
  assert.equal(layers.tryAcquire('map-layers', 0, 220), true);
  assert.equal(layers.tryAcquire('map-layers', 80, 220), false, 'accidental double skips no style');
  assert.equal(layers.tryAcquire('map-layers', 300, 220), true);
  assert.equal(layers.tryAcquire('map-layers', 600, 220), true);
});

test('tapGuard: keys are independent (different song never blocked)', () => {
  const g = TG.createTapGuard();
  assert.equal(g.tryAcquire('song:a', 0), true);
  assert.equal(g.tryAcquire('song:a', 10), false, 'same song double-tap blocked');
  assert.equal(g.tryAcquire('song:b', 10), true, 'different song proceeds');
  assert.equal(g.tryAcquire('transport', 10), true);
  g.release('song:a');
  assert.equal(g.tryAcquire('song:a', 20), true, 'same song re-tappable after settle');
});

test('tapGuard: latch — first decision wins, reset reopens', () => {
  const g = TG.createTapGuard();
  assert.equal(g.tryAcquire('route-decision:p1', 0), true, 'accept');
  assert.equal(g.tryAcquire('route-decision:p1', 50), false, 'decline race loses');
  assert.equal(g.tryAcquire('route-decision:p2', 60), true, 'next proposal decidable');
  g.reset('route-decision:p1');
  assert.equal(g.tryAcquire('route-decision:p1', 70), true, 'reset reopens (modal reopen)');
});

// ── Destination version monotonicity (behavioural) ───────────────
test('destination version: sender sequence strictly increases in same ms', () => {
  let v = 0;
  v = TG.nextMonotonicVersion(v, 5000);
  assert.equal(v, 5000);
  v = TG.nextMonotonicVersion(v, 5000);
  assert.equal(v, 5001, 'set→clear same millisecond still orders');
  v = TG.nextMonotonicVersion(v, 4000);
  assert.equal(v, 5002, 'clock step-back cannot reuse a version');
});

test('destination version: receiver drops stale, accepts newer, tolerates legacy', () => {
  assert.equal(TG.isStaleDestinationVersion(100, 0), false, 'first broadcast accepted');
  assert.equal(TG.isStaleDestinationVersion(100, 100), true, 'duplicate version stale');
  assert.equal(TG.isStaleDestinationVersion(99, 100), true, 'queued older flush dropped');
  assert.equal(TG.isStaleDestinationVersion(101, 100), false, 'newer accepted');
  assert.equal(TG.isStaleDestinationVersion(undefined, 100), false, 'legacy no-version accepted');
  assert.equal(TG.isStaleDestinationVersion('100', 100), false, 'malformed accepted, not trusted');
  assert.equal(TG.advanceDestinationVersion(100, 101), 101);
  assert.equal(TG.advanceDestinationVersion(100, 99), 100, 'watermark never moves back');
  assert.equal(TG.advanceDestinationVersion(100, undefined), 100);
  // Clear-then-stale-set resurrection scenario:
  let seen = TG.advanceDestinationVersion(0, 10); // set A v10
  seen = TG.advanceDestinationVersion(seen, 11); // clear v11
  assert.equal(TG.isStaleDestinationVersion(10, seen), true, 'stale set A cannot resurrect');
});

// ── Surface coverage (contracts) ─────────────────────────────────
test('start drive/create: Home, Setup, DestinationScreen guarded', () => {
  const home = readSrc('frontend/src/screens/HomeScreen.tsx');
  assert.ok(home.includes("tryAcquire('home-setup', 600)"), 'home nav guarded');
  assert.ok(home.includes("disabled={navGuard.isBusy('home-setup')}"), 'home disabled visual');
  const setup = readSrc('frontend/src/screens/SetupScreen.tsx');
  assert.ok(setup.includes("tryAcquire('setup-continue', 600)"), 'create/continue guarded');
  const dest = readSrc('frontend/src/screens/DestinationScreen.tsx');
  assert.ok(dest.includes("tryAcquire('start-drive')"), 'create session in-flight');
  assert.ok(dest.includes("if (!succeeded) createGuard.release('start-drive')"),
    'success stays latched, failure retryable');
  assert.ok(!dest.includes('isSubmittingRef'), 'ad-hoc ref replaced by shared guard');
});

test('ActiveDrive: nav, meet/theirs, route, decisions, destination, transport', () => {
  const s = readSrc('frontend/src/screens/ActiveDriveScreen.tsx');
  assert.ok(s.includes("tryAcquire('start-navigation', 800)"), 'start navigation');
  assert.ok(s.includes('navStartGuardRef'), 'nav latch retained');
  assert.equal((s.match(/tryAcquire\('partner-mode', 700\)/g) || []).length, 2,
    'meet + theirs share one flip guard');
  assert.ok(s.includes("disabled={tapGuard.isBusy('partner-mode')}"), 'partner buttons disabled visual');
  assert.ok(s.includes('route.id === selectedRouteOption?.id'), 'selected route re-tap no-op');
  assert.ok(s.includes("tryAcquire('route-proposal', 800)"), 'one proposal per burst');
  assert.ok(s.includes('proposalId = newEventId('), 'UUID proposal id');
  assert.equal((s.match(/tryAcquire\(`route-decision:\$\{proposal\.id\}`\)/g) || []).length, 2,
    'accept + decline latch per proposal');
  assert.equal((s.match(/tryAcquire\(`nav-invite:\$\{invite\.at\}`\)/g) || []).length, 2,
    'nav invite accept + decline latch');
  // Phase 3B: one shared destination-change handler serves both
  // select and clear, so exactly one in-flight latch exists.
  assert.equal((s.match(/tryAcquire\('destination-change'\)/g) || []).length, 1,
    'destination select + clear share one in-flight latch');
  assert.ok(s.includes('handleDestinationChange(null)'), 'clear uses shared handler');
  assert.ok(s.includes('handleDestinationChange(dest)'), 'select uses shared handler');
  assert.ok(s.includes("tryAcquire('drive-transport')"), 'drive transport in-flight');
});

test('destination modal + decision modals: one intent, disabled visuals', () => {
  const dm = readSrc('frontend/src/components/DestinationModal.tsx');
  assert.equal((dm.match(/tryAcquire\('destination-intent'\)/g) || []).length, 2,
    'select + clear share one intent latch');
  assert.ok(dm.includes("resetIntentGuard('destination-intent')"), 'reset on close/reopen');
  assert.ok(dm.includes("disabled={intentGuard.isBusy('destination-intent')}"), 'rows disabled visual');
  for (const f of ['RouteProposalModal.tsx', 'NavInviteModal.tsx']) {
    const m = readSrc(`frontend/src/components/${f}`);
    assert.ok(m.includes('const [decided, setDecided]'), `${f} decided latch`);
    assert.ok(m.includes('disabled={decided}') || m.includes('disabled={!canStart || decided}'),
      `${f} buttons disable on first tap`);
  }
});

test('music: song select keyed, transport in-flight, UUID event ids', () => {
  const tab = readSrc('frontend/src/components/MusicTab.tsx');
  assert.ok(tab.includes('tryAcquire(`song:${song.id}`)'), 'song select keyed guard');
  assert.ok(tab.includes("tryAcquire('transport')"), 'transport in-flight');
  assert.ok(tab.includes("disabled={tapGuard.isBusy('transport')}"), 'transport disabled visual');
  const search = readSrc('frontend/src/screens/MusicSearchScreen.tsx');
  assert.ok(search.includes('tryAcquire(`song:${song.id}`)'), 'search song guard');
  assert.ok(search.includes('isLoading={selectingSongId === item.id}'), 'search row spinner');
});

test('map: layers/external/recenter guarded, auto-fit never blocked', () => {
  const bar = readSrc('frontend/src/components/MapActionBar.tsx');
  assert.ok(bar.includes("tryAcquire('map-layers', 220)"), 'layers cooldown');
  assert.ok(bar.includes("tryAcquire('external-maps', 1500)"), 'external maps cooldown');
  assert.ok(bar.includes("tryAcquire('map-recenter', 350)"), 'recenter cooldown');
  const map = readSrc('frontend/src/components/DriveMap.tsx');
  assert.ok(map.includes("tryAcquire('external-maps', Date.now(), 1500)"), 'fallback external guarded');
  assert.ok(map.includes('const recenterCamera = useCallback'), 'internal recenter split');
  assert.ok(map.includes('recenterCamera();'), 'auto-fit effects call unguarded internal');
  assert.ok(map.includes('onPress={handleRecenter}'), 'nav recenter tap guarded');
});

test('idempotency: UUID eventIds on broadcasts, no Date.now ids', () => {
  const ctx = readSrc('frontend/src/context/AppContext.tsx');
  for (const prefix of ['dest-set', 'dest-clr', 'nav-start', 'nav-stop', 'nav-ended',
    'music-inv', 'music-play', 'prop', 'route-decision',
    'session-decision', 'vibe', 'msg']) {
    assert.ok(ctx.includes(`newEventId('${prefix}')`), `${prefix} UUID eventId`);
  }
  // No broadcast identity minted from the clock anywhere in src.
  const srcRoot = path.join(repoRoot, 'frontend/src');
  const hits = [];
  const pattern = /(eventId|proposalId)[:=] *`[a-z-]+-\$\{Date\.now\(\)\}`/;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry.name)) {
        const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
        lines.forEach((line, idx) => {
          if (pattern.test(line)) hits.push(`${path.relative(repoRoot, full)}:${idx + 1}: ${line.trim()}`);
        });
      }
    }
  };
  walk(srcRoot);
  assert.equal(hits.join('\n'), '', `Date.now broadcast ids remain:\n${hits.join('\n')}`);
  const eventIdUtil = readSrc('frontend/src/utils/eventId.ts');
  assert.ok(eventIdUtil.includes('Crypto.randomUUID()'), 'UUID source is expo-crypto');
});

test('idempotency: receiver dedupe + destination monotonic receive', () => {
  const ctx = readSrc('frontend/src/context/AppContext.tsx');
  assert.ok(ctx.includes('lastPartnerDestinationVersionRef'), 'partner version watermark');
  assert.equal((ctx.match(/isStaleDestinationVersion\(/g) || []).length, 2,
    'set + clear both monotonic-gated');
  assert.ok(ctx.includes('nextDestinationBroadcastVersion()'), 'sender monotonic version');
  assert.ok(ctx.includes('destination: null,') && ctx.includes('version: payload.version'),
    'clear carries its version into state');
  // Acked session decision: one id minted before sendOnce, reused on retry.
  const acked = ctx.slice(ctx.indexOf('broadcastSessionDecisionAcked'));
  assert.ok(acked.indexOf("newEventId('session-decision')") < acked.indexOf('const sendOnce'),
    'retry reuses the same idempotency key');
  // New dedupes sit behind the partner sender check.
  assert.ok(ctx.includes("isDuplicate((payload as { eventId?: string } | null)?.eventId)"),
    'vibe/message dedupe');
});
