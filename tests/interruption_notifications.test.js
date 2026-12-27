const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');
const ts = require(path.join(repoRoot, 'frontend/node_modules/typescript'));

function loadTsModule(relPath) {
  const src = readSrc(relPath);
  const out = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', out)(mod, mod.exports, () => {
    throw new Error(`unstubbed import in ${relPath}`);
  });
  return mod.exports;
}

const policy = loadTsModule(
  'frontend/src/services/interruptionNotifications.ts'
);
const { InterruptionNotificationPolicy, PARTNER_QUIET_MS, SYNC_LOST_MS, SYNC_LOST_CONFIRM_MS } =
  policy;

test('Interruption notification policy (background-hours)', async (t) => {
  await t.test('partner quiet: once per episode at 2min, recovery once', () => {
    const p = new InterruptionNotificationPolicy();
    const base = {
      foreground: false,
      lastPartnerFixAtMs: 1_000_000,
      partnerConnected: true,
      partnerName: 'Sam',
    };
    assert.equal(
      p.checkPartnerQuiet({ ...base, nowMs: 1_000_000 + PARTNER_QUIET_MS - 1 }),
      null,
      'not yet quiet'
    );
    const notice = p.checkPartnerQuiet({
      ...base,
      nowMs: 1_000_000 + PARTNER_QUIET_MS,
    });
    assert.equal(notice.kind, 'partner_quiet');
    assert.equal(notice.channelId, 'drive-alerts');
    assert.match(notice.body, /Sam/);
    assert.equal(
      p.checkPartnerQuiet({ ...base, nowMs: 1_000_000 + PARTNER_QUIET_MS + 60_000 }),
      null,
      'once per episode'
    );
    const recovered = p.observePartnerFix({
      foreground: false,
      partnerName: 'Sam',
    });
    assert.equal(recovered.kind, 'partner_recovered');
    assert.equal(
      p.observePartnerFix({ foreground: false, partnerName: 'Sam' }),
      null,
      'recovery once'
    );
    // A new quiet episode earns a new alert.
    assert.equal(
      p.checkPartnerQuiet({ ...base, nowMs: 1_000_000 + PARTNER_QUIET_MS * 3 })
        .kind,
      'partner_quiet'
    );
  });

  await t.test('foreground never notifies and does not consume the episode', () => {
    const p = new InterruptionNotificationPolicy();
    const quiet = {
      nowMs: 10_000_000,
      lastPartnerFixAtMs: 10_000_000 - PARTNER_QUIET_MS - 1,
      partnerConnected: true,
    };
    assert.equal(p.checkPartnerQuiet({ ...quiet, foreground: true }), null);
    // Backgrounding inside the same episode still alerts.
    assert.equal(
      p.checkPartnerQuiet({ ...quiet, foreground: false }).kind,
      'partner_quiet'
    );
    // Recovery seen in foreground: no banner, flag cleared.
    assert.equal(p.observePartnerFix({ foreground: true }), null);
    assert.equal(p.observePartnerFix({ foreground: false }), null);
    // One-shot events in foreground: suppressed, dedupe not consumed.
    const ev = {
      kind: 'destination_changed',
      nowMs: 20_000_000,
      detail: 'Pune',
      dedupeKey: 'e1',
    };
    assert.equal(p.event({ ...ev, foreground: true }), null);
    assert.equal(p.event({ ...ev, foreground: false }).kind, 'destination_changed');
  });

  await t.test('no partner / no fix yet never reads as quiet', () => {
    const p = new InterruptionNotificationPolicy();
    assert.equal(
      p.checkPartnerQuiet({
        nowMs: 10_000_000,
        foreground: false,
        lastPartnerFixAtMs: null,
        partnerConnected: true,
      }),
      null
    );
    assert.equal(
      p.checkPartnerQuiet({
        nowMs: 10_000_000,
        foreground: false,
        lastPartnerFixAtMs: 1,
        partnerConnected: false,
      }),
      null
    );
  });

  await t.test('sync lost: >30s continuous, once, recovery once', () => {
    const p = new InterruptionNotificationPolicy();
    const at = (nowMs, healthy, foreground = false) =>
      p.observeSync({ nowMs, healthy, foreground });
    assert.equal(at(0, true), null);
    assert.equal(at(1_000, false), null, 'episode starts');
    assert.equal(at(SYNC_LOST_MS, false), null, 'not yet >30s since last success');
    assert.equal(at(SYNC_LOST_MS + 1, false).kind, 'sync_lost');
    assert.equal(at(1_000 + SYNC_LOST_MS + 60_000, false), null, 'once');
    assert.equal(at(200_000, true).kind, 'sync_recovered');
    assert.equal(at(201_000, true), null, 'recovery once');
    // A blip that heals inside 30s never alerts.
    assert.equal(at(300_000, false), null);
    assert.equal(at(310_000, true), null);
    assert.equal(at(400_000, false), null, 'new episode: confirm window first');
    assert.equal(
      at(400_000 + SYNC_LOST_CONFIRM_MS, false).kind,
      'sync_lost',
      'last success is old, so confirm window is the only wait'
    );
  });

  await t.test('sync lost in foreground does not consume the alert', () => {
    const p = new InterruptionNotificationPolicy();
    assert.equal(p.observeSync({ nowMs: 0, healthy: false, foreground: true }), null);
    assert.equal(
      p.observeSync({ nowMs: SYNC_LOST_MS + 1, healthy: false, foreground: true }),
      null
    );
    assert.equal(
      p.observeSync({ nowMs: SYNC_LOST_MS + 2, healthy: false, foreground: false })
        .kind,
      'sync_lost'
    );
  });

  await t.test('sync lost anchors at last success, not first failure (emulator 65s case)', () => {
    // Airplane at t=0 just after a heartbeat success. Failure is
    // first OBSERVED at +28s (20s cadence + 8s timeout). Old clock
    // started there -> alert at 58s + 15s check cadence = 70-85s.
    const p = new InterruptionNotificationPolicy();
    const obs = (nowMs, healthy, foreground = false) =>
      p.observeSync({ nowMs, healthy, foreground, lastSuccessAtMs: 0 });
    assert.equal(obs(0, true), null);
    assert.equal(obs(28_000, false), null, 'first failure observed');
    assert.equal(obs(30_000, false), null, 'not yet >30s since success');
    assert.equal(obs(32_999, false), null, 'confirm window not yet met');
    assert.equal(obs(33_000, false).kind, 'sync_lost', 'fires ~33s after last success');
    assert.equal(obs(90_000, false), null, 'once');
    assert.equal(
      p.observeSync({ nowMs: 95_000, healthy: true, foreground: false, lastSuccessAtMs: 95_000 }).kind,
      'sync_recovered'
    );
  });

  await t.test('brief blip first noticed late never alerts', () => {
    const p = new InterruptionNotificationPolicy();
    const obs = (nowMs, healthy) =>
      p.observeSync({ nowMs, healthy, foreground: false, lastSuccessAtMs: 0 });
    assert.equal(obs(0, true), null);
    // Socket drops at +31s (past 30s since success) but heals 3s
    // later, inside the confirm window: no alert, no recovery.
    assert.equal(obs(31_000, false), null);
    assert.equal(obs(34_000, true), null, 'healed inside confirm window');
    // Still unhealthy at confirm boundary does alert.
    const p2 = new InterruptionNotificationPolicy();
    const obs2 = (nowMs, healthy) =>
      p2.observeSync({ nowMs, healthy, foreground: false, lastSuccessAtMs: 0 });
    assert.equal(obs2(31_000, false), null);
    assert.equal(obs2(31_000 + SYNC_LOST_CONFIRM_MS - 1, false), null);
    assert.equal(obs2(31_000 + SYNC_LOST_CONFIRM_MS, false).kind, 'sync_lost');
  });

  await t.test('sync lost foreground past threshold does not consume, background fires', () => {
    const p = new InterruptionNotificationPolicy();
    const obs = (nowMs, foreground) =>
      p.observeSync({ nowMs, healthy: false, foreground, lastSuccessAtMs: 0 });
    assert.equal(obs(28_000, true), null);
    assert.equal(obs(40_000, true), null, 'foreground: in-app pill owns it');
    assert.equal(obs(41_000, false).kind, 'sync_lost', 'backgrounding earns the alert');
  });

  await t.test('event dedupe + cooldowns per kind', () => {
    const p = new InterruptionNotificationPolicy();
    const dest = (nowMs, dedupeKey) =>
      p.event({
        kind: 'destination_changed',
        foreground: false,
        nowMs,
        detail: 'Airport',
        dedupeKey,
        partnerName: 'Sam',
      });
    assert.match(dest(0, 'a').body, /Airport/);
    assert.equal(dest(1_000, 'a'), null, 'same event deduped');
    assert.equal(dest(5_000, 'b'), null, 'inside 10s cooldown');
    assert.equal(dest(10_000, 'b').kind, 'destination_changed', 'cooldown over');
    // Vibe cooldown is independent of destination.
    const vibe = (nowMs, key) =>
      p.event({
        kind: 'vibe_message',
        foreground: false,
        nowMs,
        detail: 'on my way',
        dedupeKey: key,
      });
    assert.equal(vibe(10_000, 'v1').kind, 'vibe_message');
    assert.equal(vibe(20_000, 'v2'), null, 'vibe 15s cooldown');
    assert.equal(vibe(25_000, 'v2').kind, 'vibe_message');
    // Partner ended: once per session key, no cooldown across sessions.
    const ended = (nowMs, key) =>
      p.event({ kind: 'partner_ended', foreground: false, nowMs, dedupeKey: key });
    assert.equal(ended(30_000, 'ended:s1').channelId, 'drive-alerts');
    assert.equal(ended(31_000, 'ended:s1'), null, 'multi-path end deduped');
    assert.equal(ended(32_000, 'ended:s2').kind, 'partner_ended');
    // Music stopped: 60s cooldown.
    const music = (nowMs, key) =>
      p.event({ kind: 'music_stopped', foreground: false, nowMs, dedupeKey: key });
    assert.equal(music(40_000, 'm1').kind, 'music_stopped');
    assert.equal(music(90_000, 'm2'), null);
    assert.equal(music(100_000, 'm2').kind, 'music_stopped');
  });

  await t.test('reset clears episodes, cooldowns and dedupe', () => {
    const p = new InterruptionNotificationPolicy();
    p.event({
      kind: 'partner_ended',
      foreground: false,
      nowMs: 0,
      dedupeKey: 'ended:s1',
    });
    p.reset();
    assert.equal(
      p.event({
        kind: 'partner_ended',
        foreground: false,
        nowMs: 1,
        dedupeKey: 'ended:s1',
      }).kind,
      'partner_ended'
    );
  });

  await t.test('partner-supplied text is capped in notice content', () => {
    const notice = policy.interruptionNoticeContent(
      'vibe_message',
      'x'.repeat(500),
      'y'.repeat(500)
    );
    assert.ok(notice.title.length < 200);
    assert.ok(notice.body.length <= 120);
  });
});

test('Background-hours wiring contracts', async (t) => {
  const loc = readSrc('frontend/src/services/locationService.ts');
  const ctx = readSrc('frontend/src/context/AppContext.tsx');
  const driveNotif = readSrc('frontend/src/services/driveNotificationService.ts');
  const svc = readSrc('frontend/src/services/interruptionNotificationService.ts');
  const nav = readSrc('frontend/src/navigation/RootNavigator.tsx');
  const battery = readSrc('frontend/src/services/batteryExemption.ts');

  await t.test('stationary phones keep sending (distanceInterval 0)', () => {
    assert.ok(!loc.includes('distanceInterval: 25'), 'bg distance gate removed');
    assert.ok(!loc.includes('distanceInterval: 10'), 'fg distance gate removed');
    assert.ok(
      (loc.match(/distanceInterval: 0/g) || []).length >= 2,
      'bg + fg heartbeat fixes'
    );
    assert.ok(loc.includes('bgOptionsAppliedThisProcess'), 'stale-options task restarted once per process');
    assert.ok(loc.includes('BG_LAST_PERSIST_KEY'), 'persist throttle survives headless contexts');
    assert.ok(loc.includes('backgroundPersistIntervalMs'), 'parked persist cadence');
    assert.ok(loc.includes('refreshLocationSharingOnForeground'), 'foreground repair exported');
  });

  await t.test('background persist cadence maths', () => {
    // Behavioural: extract the pure function and run it.
    const start = loc.indexOf('export function backgroundPersistIntervalMs');
    const end = loc.indexOf('\n}', start) + 2;
    const fnSrc = loc.slice(start, end).replace('export function', 'function');
    const out = ts.transpileModule(fnSrc, {
      compilerOptions: { module: ts.ModuleKind.CommonJS },
    }).outputText;
    const fn = new Function(`${out}; return backgroundPersistIntervalMs;`)();
    assert.equal(fn(null), 15_000, 'unknown speed = moving');
    assert.equal(fn(10), 15_000, 'moving 15s');
    assert.equal(fn(1.4), 30_000, 'parked 30s');
    assert.equal(fn(0), 30_000, 'stationary 30s');
    // Acceptance bound: write age + viewer heartbeat poll < 60s.
    assert.ok(fn(0) + 20_000 < 60_000, 'parked puck age bound');
    assert.ok(fn(10) + 20_000 < 60_000, 'moving puck age bound');
  });

  await t.test('viewer return re-seeds from durable row in one round trip', () => {
    assert.ok(ctx.includes('refreshLocationSharingOnForeground()'), 'own fix + bg re-ensure on return');
    assert.ok(ctx.includes('seedPartnerId'), 'direct partner-row seed');
    assert.ok(ctx.includes('fixAt <= lastPartnerFixAtRef.current'), 'seed never rewinds');
  });

  await t.test('all interruption kinds are wired in AppContext', () => {
    for (const kind of [
      'destination_changed',
      'route_changed',
      'partner_ended',
      'vibe_message',
      'music_stopped',
    ]) {
      assert.ok(ctx.includes(`'${kind}'`), `${kind} wired`);
    }
    assert.ok(ctx.includes('checkInterruptionEpisodes'), 'episode timer');
    assert.ok(ctx.includes('setInterval(checkInterruptionEpisodes, 5_000)'), '5s local check, no network');
    assert.ok(ctx.includes('lastSyncSuccessAtRef'), 'sync-lost clock anchors at last success');
    assert.ok(ctx.includes('checkMembersQuiet'), 'per-member quiet wired');
    assert.ok(ctx.includes('observeSync'), 'sync lost wired');
    assert.ok(ctx.includes('observeMemberFix'), 'per-member recovery wired');
    assert.ok(ctx.includes('lastDriveTransportActionAtMs'), 'own shade pause suppresses music alert');
    assert.ok(ctx.includes('interruptionPolicyRef.current.reset()'), 'policy reset per drive');
  });

  await t.test('channels, category, tap-to-drive, handler branch', () => {
    assert.ok(svc.includes('AndroidImportance.HIGH'), 'alerts channel high');
    assert.ok(svc.includes('AndroidImportance.DEFAULT'), 'updates channel default');
    assert.ok(svc.includes("screen: 'ActiveDrive'"), 'tap target in payload');
    assert.ok(svc.includes('INTERRUPTION_CATEGORY_ID'), 'open-drive category');
    assert.ok(driveNotif.includes("data?.pdKind"), 'handler does not suppress interruption banners');
    assert.ok(driveNotif.includes('registerOpenDriveHandler'), 'tap routing registry');
    assert.ok(nav.includes('registerOpenDriveHandler(openDrive)'), 'navigator registers tap handler');
    assert.ok(nav.includes('getLastNotificationResponseAsync'), 'cold-start tap replay');
    assert.ok(nav.includes("navigationRef.navigate('ActiveDrive')"), 'tap lands on drive');
  });

  await t.test('battery exemption never pops settings over another app', () => {
    assert.ok(battery.includes("AppState.currentState !== 'active'"), 'backgrounded ask deferred');
    assert.ok(battery.includes('ASK_THROTTLE_MS'), '24h throttle kept');
  });

  await t.test('acceptance tests + honest limits documented', () => {
    const doc = readSrc('docs/background-drive-notifications.md');
    assert.match(doc, /puck age < 1min|puck age stays < 1 min/);
    assert.match(doc, /within 5s|live < 5s/);
    assert.match(doc, /Force-stop cannot be overcome/);
    assert.match(doc, /Real phones/);
  });
});
