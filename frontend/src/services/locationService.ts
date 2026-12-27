import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { RealtimeChannel } from '@supabase/supabase-js';
import { supabase } from './supabaseClient';
import {
  locationCadence,
  shouldBroadcastFix,
  type CadenceQuality,
} from './locationCadence';

let locationSubscription: Location.LocationSubscription | null = null;
let lastPersistedAt = 0;
let isTrackingActive = false;

export interface RichCoords {
  latitude: number;
  longitude: number;
  heading?: number | null;
  speed?: number | null;
  accuracy?: number | null;
  // True when the OS flags this fix as coming from a mock/fake location
  // provider (Developer options → mock location app, emulators). Carried
  // through so the partner can be told the position is a test location —
  // flagged, never blocked: test devices and emulators legitimately
  // report mocked fixes.
  mocked?: boolean;
}

let currentLocationCallback: ((coords: RichCoords) => void) | null = null;

// Remembered so navigation mode can restart the watcher at a navigation-grade cadence.
// NOTE: deliberately does NOT key on the channel object. The app recreates
// its Realtime channel during session setup, and keying watcher restarts on
// channel identity restarted the native GPS watcher on every recreation.
let activeTrackingArgs: {
  sessionId: string;
  userId: string;
  fallbackChannel: RealtimeChannel | null;
  // False while waiting solo (no partner yet): the watcher feeds ONLY
  // the local callback (own puck / navigation / progress) — nothing
  // is broadcast, persisted, or background-shared until a partner
  // exists to share with. Own location must move during navigation
  // whether or not a partner has joined (device test 2026-12-27:
  // tracking used to start only once a partner was present, so a
  // solo/waiting navigation puck, camera, remaining distance and
  // off-route detection were all frozen on the one-shot mount fix).
  sharing: boolean;
} | null = null;
let navigationMode = false;

// Watcher generation: every (re)start and every full stop bumps it.
// watchPositionAsync resolves asynchronously, so a superseded start
// can resolve AFTER its replacement — the old .then handler then
// removed the CURRENT subscription and installed the stale one
// (wrong cadence, and its callback closure still carried the old
// session/user for persists). Stale generations now remove
// themselves and their callbacks/one-shots are inert.
let watcherGeneration = 0;
// Last fix delivered to the local callback by ANY foreground path.
// The background task uses it as a watchdog: if the foreground
// watcher dies silently (native error, OEM kill) while the
// background task lives, background fixes feed the own puck instead
// of leaving it frozen while the partner sees us move.
let lastOwnFixAtMs = 0;
export const OWN_FIX_STALE_MS = 6_000;
// Bounded watcher-start retry: a rejected watchPositionAsync used
// to leave own location frozen for the whole drive with only a
// console.warn. Retry a few times with backoff, reset on any fix.
let watchRetryAttempts = 0;
let watchRetryTimer: ReturnType<typeof setTimeout> | null = null;
const WATCH_RETRY_MAX = 3;

function noteOwnFixDelivered(): void {
  lastOwnFixAtMs = Date.now();
  watchRetryAttempts = 0;
}

// ─── Adaptive broadcast cadence (PR #42) ─────────────────────────
// The local callback still receives every fix (own puck/navigation
// never degrade); only the partner broadcast is gated by policy.
// Context (partner gap / link quality / meet / screen) is pushed in
// by AppContext + ActiveDriveScreen via setLocationCadenceContext.
let cadenceContext: {
  partnerGapM: number | null;
  meeting: boolean;
  screenOn: boolean;
  quality: CadenceQuality;
} = { partnerGapM: null, meeting: false, screenOn: true, quality: 'live' };
let lastBroadcastAtMs = 0;
let lastBroadcastPos: { latitude: number; longitude: number } | null = null;

export function setLocationCadenceContext(
  patch: Partial<typeof cadenceContext>
): void {
  cadenceContext = { ...cadenceContext, ...patch };
}

function displacementM(
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number }
): number {
  const R = 6_371_000;
  const dLat = ((b.latitude - a.latitude) * Math.PI) / 180;
  const dLng = ((b.longitude - a.longitude) * Math.PI) / 180;
  const lat1 = (a.latitude * Math.PI) / 180;
  const lat2 = (b.latitude * Math.PI) / 180;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** True when this fix should go out on the broadcast channel. */
function cadenceAllowsBroadcast(
  latitude: number,
  longitude: number,
  speedMps: number | null,
  screenOnOverride?: boolean
): boolean {
  const cadence = locationCadence({
    speedMps,
    partnerGapM: cadenceContext.partnerGapM,
    navigating: navigationMode,
    meeting: cadenceContext.meeting,
    screenOn: screenOnOverride ?? cadenceContext.screenOn,
    quality: cadenceContext.quality,
  });
  const now = Date.now();
  const allowed = shouldBroadcastFix({
    cadence,
    nowMs: now,
    lastBroadcastAtMs,
    displacementM: lastBroadcastPos
      ? displacementM(lastBroadcastPos, { latitude, longitude })
      : null,
  });
  if (allowed) {
    lastBroadcastAtMs = now;
    lastBroadcastPos = { latitude, longitude };
  }
  return allowed;
}

// The live channel is resolved at SEND time through this provider, so
// broadcasts always go out on the current channel even after the app
// recreates it — without ever restarting the GPS watcher.
let channelProvider: (() => RealtimeChannel | null) | null = null;

export function setChannelProvider(
  provider: (() => RealtimeChannel | null) | null
): void {
  channelProvider = provider;
}

function resolveChannel(): RealtimeChannel | null {
  try {
    return channelProvider?.() ?? activeTrackingArgs?.fallbackChannel ?? null;
  } catch {
    return activeTrackingArgs?.fallbackChannel ?? null;
  }
}

// ─── Durable session_locations writes ─────────────────────────────
// The partner's heartbeat poll reads this row when realtime
// broadcasts are lost, so a silently failed write disables the
// fallback exactly when it is needed. Supabase reports write
// failures in the result's error field (it does not throw), so
// success is checked explicitly. A failed write gets exactly ONE
// retry ~3s later — enough to ride out a transient network blip,
// never a retry loop: in a genuine dead zone the next throttled
// write follows within 15s anyway.
const WRITE_RETRY_DELAY_MS = 3000;

// A pending retry belongs to the drive that scheduled it: a full
// stop cancels it, so an ended/left drive never gets one last GPS
// write 3s later. It also never outlives a newer write, whose row
// it would otherwise rewind to the older position.
let writeRetryTimer: ReturnType<typeof setTimeout> | null = null;
let writeSeq = 0;
let shareEpoch = 0;

function cancelPendingLocationWrites(): void {
  shareEpoch += 1;
  if (writeRetryTimer) {
    clearTimeout(writeRetryTimer);
    writeRetryTimer = null;
  }
}

// When the OS actually took this fix. Deferred/batched background
// deliveries can arrive minutes late, and stamping them "now" showed
// an old position as live. A missing, future or absurdly old clock
// (mock providers report 0) falls back to receipt time.
const MAX_FIX_AGE_MS = 24 * 60 * 60 * 1000;
export function fixTakenAtMs(timestamp: unknown, nowMs: number = Date.now()): number {
  if (typeof timestamp !== 'number' || !isFinite(timestamp)) return nowMs;
  const age = nowMs - timestamp;
  return age >= 0 && age <= MAX_FIX_AGE_MS ? timestamp : nowMs;
}

function validCoords(latitude: unknown, longitude: unknown): boolean {
  return (
    typeof latitude === 'number' &&
    typeof longitude === 'number' &&
    Math.abs(latitude) <= 90 &&
    Math.abs(longitude) <= 180
  );
}

async function upsertSessionLocationOnce(
  sessionId: string,
  userId: string,
  latitude: number,
  longitude: number,
  takenAtMs: number
): Promise<boolean> {
  try {
    const { error } = await supabase.from('session_locations').upsert(
      {
        session_id: sessionId,
        user_id: userId,
        latitude,
        longitude,
        updated_at: new Date(takenAtMs).toISOString(),
      },
      { onConflict: 'session_id,user_id' }
    );
    return !error;
  } catch {
    return false;
  }
}

export async function persistSessionLocation(
  sessionId: string,
  userId: string,
  latitude: number,
  longitude: number,
  takenAtMs: number = Date.now()
): Promise<void> {
  const seq = ++writeSeq;
  const epoch = shareEpoch;
  if (await upsertSessionLocationOnce(sessionId, userId, latitude, longitude, takenAtMs)) return;
  if (epoch !== shareEpoch || seq !== writeSeq) return;
  if (writeRetryTimer) clearTimeout(writeRetryTimer);
  writeRetryTimer = setTimeout(() => {
    writeRetryTimer = null;
    if (epoch !== shareEpoch || seq !== writeSeq) return;
    void upsertSessionLocationOnce(sessionId, userId, latitude, longitude, takenAtMs);
  }, WRITE_RETRY_DELAY_MS);
}

// ─── Background location ─────────────────────────────────────────────────────
// watchPositionAsync only delivers while the app is in the foreground.
// During a real drive the phone is locked or the app is minimised, so
// tracking ALSO runs through expo-location's background updates with a
// location foreground service (Android) / background location mode
// (iOS). The service keeps the whole process alive, which is also
// what lets music keep playing while the app is minimised — every
// music provider in this app only runs inside a drive.
//
// The task below fires both in the main JS context (app alive: the
// realtime broadcast goes out live) and in a headless context (app
// swiped away / UI asleep: module state is empty, so the session is
// recovered from AsyncStorage and the durable session_locations row
// is written — the partner's REST poll reads that row, so proximity
// keeps updating either way).
export const BACKGROUND_LOCATION_TASK = 'parallel-drive-background-location';
const BG_SESSION_KEY = 'pd.bg.sessionId';
const BG_USER_KEY = 'pd.bg.userId';
// Persisted so the durable-write throttle survives headless JS
// contexts (each may start with empty module state, which used to
// mean a session_locations upsert on every 10s fix — 360/hr instead
// of the intended ≤240/hr).
const BG_LAST_PERSIST_KEY = 'pd.bg.lastPersistAtMs';
let lastBackgroundPersistAt = 0;
let bgTrackingGen = 0;
// True once THIS process has started background updates with the
// current options. A task left running by an older build keeps its
// old options (e.g. distanceInterval 25, which silences a parked
// partner for hours) until restarted — so the first ensure of a
// process restarts an already-running task exactly once.
let bgOptionsAppliedThisProcess = false;

/** Durable-write cadence from the background task. Moving: 15s, so
 *  the partner's puck age stays ≪1min even on the REST-poll path
 *  (≤15s write age + ≤20s heartbeat poll). Parked (known speed
 *  <1.5m/s): 30s heartbeat — position is not changing, and
 *  ≤30s + ≤20s poll still beats the 1min acceptance bound at half
 *  the writes (120/hr). Unknown speed counts as moving. */
export function backgroundPersistIntervalMs(speedMps: number | null): number {
  return speedMps !== null && speedMps < 1.5 ? 30_000 : 15_000;
}

// Background start/stop are serialised (post-PR #45). Interleaved,
// a stop could pass its generation check, then a new drive's ensure
// saw the OLD task as "already started" and skipped starting it, and
// the stop then killed the task — the new drive silently lost
// background sharing. Each op still captures its generation at CALL
// time, so a stop queued before a newer start stays a no-op for it.
let bgOpChain: Promise<void> = Promise.resolve();
function runBgExclusive(op: () => Promise<void>): Promise<void> {
  const run = bgOpChain.then(op, op);
  bgOpChain = run.catch(() => {});
  return run;
}


// ─── Fail-closed session check for background writes (audit F3) ──
// The headless task outlives the UI: if the drive ended while the app
// was killed (partner ended it, lease expired, user ended it on
// another surface), the task must NOT keep writing/broadcasting GPS —
// rows deleted at end would be resurrected and readable by the
// ex-partner. So every background fix first re-reads the session row
// and shares only while the session is verifiably live: the user is
// still a participant, status is waiting (inside the 2h join window —
// the creator tracks while waiting so the partner sees them on join)
// or active, and no expiry timestamp has passed. Any doubt — query
// error, missing row, ended/expired — means no broadcast, no write.
// A confirmed-dead session also self-heals: background updates stop
// and the persisted identity is forgotten, so a killed app cannot
// keep sharing indefinitely. A transient query failure only skips
// this fix; the next one re-checks.
const WAITING_WINDOW_MS = 2 * 60 * 60 * 1000;

// R2-4: once the location RLS migration applies, ended/expired
// sessions are INVISIBLE to this query (SELECT policy hides them),
// so "missing row" is how a dead session presents — indistinguishable
// from a transient read failure on any single fix. N consecutive
// missing rows (with no query error) is therefore treated as
// confirmed-dead and self-heals exactly like a visible ended row.
// The count is persisted: headless task invocations may each get a
// fresh JS context, so an in-memory counter could reset forever and
// the foreground service would claim "Sharing your location"
// indefinitely. A live row or a different session resets it; a query
// error neither counts nor resets (transient: skip this fix only).
const BG_MISSING_KEY = 'pd.bg.missingSessionReads';
const MISSING_READS_CONFIRM_DEAD = 3;

async function noteMissingSessionRead(sessionId: string): Promise<boolean> {
  try {
    const raw = await AsyncStorage.getItem(BG_MISSING_KEY);
    let count = 1;
    if (raw) {
      const prev = JSON.parse(raw) as { sessionId?: string; count?: number };
      if (prev.sessionId === sessionId && typeof prev.count === 'number') {
        count = prev.count + 1;
      }
    }
    await AsyncStorage.setItem(
      BG_MISSING_KEY,
      JSON.stringify({ sessionId, count })
    );
    return count >= MISSING_READS_CONFIRM_DEAD;
  } catch {
    return false; // cannot persist → stay fail-closed, keep skipping
  }
}

async function clearMissingSessionReads(): Promise<void> {
  await AsyncStorage.removeItem(BG_MISSING_KEY).catch(() => {});
}

/**
 * True while `sessionId`/`userId` is still the drive this device is
 * sharing for. Checked after every await in the background path: the
 * drive may have been ended, left or replaced meanwhile. Headless
 * contexts have no module state, so the persisted identity answers.
 */
async function isCurrentShareTarget(sessionId: string, userId: string): Promise<boolean> {
  if (activeTrackingArgs) {
    return (
      isTrackingActive &&
      activeTrackingArgs.sharing &&
      activeTrackingArgs.sessionId === sessionId &&
      activeTrackingArgs.userId === userId
    );
  }
  try {
    const [storedSession, storedUser] = await Promise.all([
      AsyncStorage.getItem(BG_SESSION_KEY),
      AsyncStorage.getItem(BG_USER_KEY),
    ]);
    return storedSession === sessionId && storedUser === userId;
  } catch {
    return false; // cannot confirm → fail closed
  }
}

async function selfHealDeadSession(sessionId: string, userId: string): Promise<void> {
  // A slow verdict about an OLD drive must not stop the one that
  // replaced it.
  if (!(await isCurrentShareTarget(sessionId, userId))) return;
  cancelPendingLocationWrites();
  bgTrackingGen++;
  isTrackingActive = false;
  activeTrackingArgs = null;
  await clearMissingSessionReads();
  await stopBackgroundUpdates();
}

async function verifySessionStillShareable(
  sessionId: string,
  userId: string
): Promise<boolean> {
  try {
    const { data, error } = await supabase
      .from('sessions')
      .select(
        'status, creator_id, partner_id, created_at, lease_expires_at, max_expires_at, scheduled_end_at'
      )
      .eq('id', sessionId)
      .maybeSingle();
    if (error) return false; // transient: cannot confirm live → fail closed, skip fix
    if (!data) {
      // Missing/invisible row: pre-migration this meant deleted;
      // post-migration it is also how ended/expired presents (R2-4).
      if (await noteMissingSessionRead(sessionId)) {
        await selfHealDeadSession(sessionId, userId);
      }
      return false;
    }
    await clearMissingSessionReads();

    let isParticipant = data.creator_id === userId || data.partner_id === userId;
    if (!isParticipant) {
      // Group drives: members 3-5 exist only on the roster. The
      // legacy pair answers without this extra read.
      const { data: member, error: memberError } = await supabase
        .from('session_participants')
        .select('user_id')
        .eq('session_id', sessionId)
        .eq('user_id', userId)
        .maybeSingle();
      if (memberError) return false; // transient: skip this fix only
      isParticipant = !!member;
    }
    const now = Date.now();
    const expired = (ts: string | null | undefined): boolean =>
      !!ts && Date.parse(ts) <= now;
    const live =
      isParticipant &&
      ((data.status === 'waiting' &&
        !!data.created_at &&
        Date.parse(data.created_at) + WAITING_WINDOW_MS > now) ||
        (data.status === 'active' &&
          !expired(data.lease_expires_at) &&
          !expired(data.max_expires_at) &&
          !expired(data.scheduled_end_at)));

    if (!live) {
      // Confirmed dead (ended / expired / no longer a participant):
      // stop the background service and forget the drive identity.
      await selfHealDeadSession(sessionId, userId);
      return false;
    }
    return true;
  } catch {
    return false; // fail closed on any unexpected failure
  }
}

try {
  TaskManager.defineTask(BACKGROUND_LOCATION_TASK, async (body: any) => {
    try {
      if (!body || body.error || !body.data) return;
      const locations = (body.data as { locations?: Location.LocationObject[] }).locations;
      if (!locations || locations.length === 0) return;
      const latest = locations[locations.length - 1];
      const { latitude, longitude } = latest.coords;
      if (!validCoords(latitude, longitude)) return;
      const takenAtMs = fixTakenAtMs(latest.timestamp);

      const sessionId =
        activeTrackingArgs?.sessionId ?? (await AsyncStorage.getItem(BG_SESSION_KEY));
      const userId = activeTrackingArgs?.userId ?? (await AsyncStorage.getItem(BG_USER_KEY));
      if (!sessionId || !userId) return;

      // Own-puck watchdog (main JS context only): if no foreground
      // fix has landed recently, this background fix is the freshest
      // truth we have — feed the local callback so puck/camera/
      // progress keep moving. Display only; the sharing gates below
      // are unchanged, and a healthy foreground watcher (1s nav /
      // 4s drive) always beats the 6s staleness bound, so this
      // never double-feeds or yanks the puck backwards.
      if (
        isTrackingActive &&
        activeTrackingArgs?.sharing &&
        activeTrackingArgs.sessionId === sessionId &&
        currentLocationCallback &&
        Date.now() - lastOwnFixAtMs > OWN_FIX_STALE_MS
      ) {
        // Stamp only: a background fix must not reset the watcher
        // retry budget (it proves nothing about the foreground
        // watcher, and resetting would unbound the retry loop).
        lastOwnFixAtMs = Date.now();
        try {
          currentLocationCallback({
            latitude,
            longitude,
            heading:
              latest.coords.heading != null && latest.coords.heading >= 0
                ? latest.coords.heading
                : null,
            speed:
              latest.coords.speed != null && latest.coords.speed >= 0
                ? latest.coords.speed
                : null,
            accuracy: latest.coords.accuracy ?? null,
            mocked: latest.mocked,
          });
        } catch {
          // callback errors are logged inside the watch path
        }
      }

      const liveChannel = resolveChannel();
      const bgSpeed =
        latest.coords.speed != null && latest.coords.speed >= 0
          ? latest.coords.speed
          : null;
      // Decide what this fix would actually send BEFORE paying the
      // session-verification SELECT: a fix that cadence gates out
      // and that is inside the persist throttle shares nothing, so
      // there is nothing to fail closed about. Steady state this
      // caps verification at max(broadcast, persist) rate instead
      // of every 10s fix (360/hr).
      const wantBroadcast =
        !!liveChannel &&
        cadenceAllowsBroadcast(latitude, longitude, bgSpeed, false);
      const storedPersistAt = Number(
        await AsyncStorage.getItem(BG_LAST_PERSIST_KEY).catch(() => null)
      );
      const lastPersistAt = Math.max(
        lastBackgroundPersistAt,
        isFinite(storedPersistAt) ? storedPersistAt : 0
      );
      const wantPersist =
        Date.now() - lastPersistAt >= backgroundPersistIntervalMs(bgSpeed);
      if (!wantBroadcast && !wantPersist) return;

      // F3: never share from the background unless the session is
      // verifiably still live (see verifySessionStillShareable).
      if (!(await verifySessionStillShareable(sessionId, userId))) return;
      // ...and that this device did not end/leave/replace the drive
      // while the verification was in flight.
      if (!(await isCurrentShareTarget(sessionId, userId))) return;

      if (wantBroadcast && liveChannel) {
        await Promise.resolve(
          liveChannel.send({
            type: 'broadcast',
            event: 'location_update',
            payload: {
              userId,
              latitude,
              longitude,
              timestamp: takenAtMs,
              mocked: latest.mocked === true,
              accuracy: latest.coords.accuracy ?? null,
              // PR #42: speed/heading ride the same message (no extra
              // counted messages) so the receiver can dead-reckon.
              speed: bgSpeed,
              heading:
                latest.coords.heading != null && latest.coords.heading >= 0
                  ? latest.coords.heading
                  : null,
            },
          })
        ).catch(() => {});
      }

      if (wantPersist) {
        if (!(await isCurrentShareTarget(sessionId, userId))) return;
        lastBackgroundPersistAt = Date.now();
        await AsyncStorage.setItem(
          BG_LAST_PERSIST_KEY,
          String(lastBackgroundPersistAt)
        ).catch(() => {});
        await persistSessionLocation(sessionId, userId, latitude, longitude, takenAtMs);
      }
    } catch {
      // Background writes are best-effort; the foreground watcher and
      // the partner's polling reconcile anything missed here.
    }
  });
} catch {
  // TaskManager unavailable (e.g. web): foreground tracking still works.
}

/**
 * Start (or confirm) background location updates for the active
 * drive. Requests the background permission at drive start — the one
 * moment the user expects it. If the user declines, tracking simply
 * stays foreground-only; nothing nags and nothing throws.
 */
function ensureBackgroundUpdates(
  sessionId: string,
  userId: string,
  gen = ++bgTrackingGen
): Promise<void> {
  return runBgExclusive(() => ensureBackgroundUpdatesLocked(sessionId, userId, gen));
}

async function ensureBackgroundUpdatesLocked(
  sessionId: string,
  userId: string,
  gen: number
): Promise<void> {
  const isStale = (): boolean =>
    !isTrackingActive ||
    bgTrackingGen !== gen ||
    activeTrackingArgs?.sessionId !== sessionId ||
    activeTrackingArgs?.userId !== userId;

  try {
    if (isStale()) return;

    await AsyncStorage.multiSet([
      [BG_SESSION_KEY, sessionId],
      [BG_USER_KEY, userId],
    ]);
    if (isStale()) {
      await AsyncStorage.multiRemove([BG_SESSION_KEY, BG_USER_KEY]).catch(() => {});
      return;
    }

    let { status } = await Location.getBackgroundPermissionsAsync();
    if (isStale()) {
      await AsyncStorage.multiRemove([BG_SESSION_KEY, BG_USER_KEY]).catch(() => {});
      return;
    }
    if (status !== 'granted') {
      const requested = await Location.requestBackgroundPermissionsAsync().catch(() => null);
      status = requested?.status ?? status;
    }
    if (isStale()) {
      await AsyncStorage.multiRemove([BG_SESSION_KEY, BG_USER_KEY]).catch(() => {});
      return;
    }
    if (status !== 'granted') return;

    const alreadyStarted = await Location.hasStartedLocationUpdatesAsync(
      BACKGROUND_LOCATION_TASK
    ).catch(() => false);
    if (isStale()) {
      if (alreadyStarted) {
        await Location.stopLocationUpdatesAsync(BACKGROUND_LOCATION_TASK).catch(() => {});
      }
      await AsyncStorage.multiRemove([BG_SESSION_KEY, BG_USER_KEY]).catch(() => {});
      return;
    }
    if (alreadyStarted && bgOptionsAppliedThisProcess) return;
    if (alreadyStarted) {
      // Task survived from an older build/process with ITS options
      // (pre-amendment builds used distanceInterval 25 — a parked
      // phone then sent nothing for hours and looked "quiet").
      // Restart once per process so current options actually apply.
      await Location.stopLocationUpdatesAsync(BACKGROUND_LOCATION_TASK).catch(
        () => {}
      );
      if (isStale()) {
        await AsyncStorage.multiRemove([BG_SESSION_KEY, BG_USER_KEY]).catch(() => {});
        return;
      }
    }

    await Location.startLocationUpdatesAsync(BACKGROUND_LOCATION_TASK, {
      accuracy: Location.Accuracy.High,
      timeInterval: 10000,
      // 0, deliberately: any positive distanceInterval suppresses
      // fixes from a stationary phone indefinitely (Android
      // minUpdateDistanceMeters), so a parked/minimised partner
      // went silent and tripped false "quiet"/offline. The 10s
      // timeInterval is the heartbeat; broadcast cadence + persist
      // throttle gate what actually leaves the device.
      distanceInterval: 0,
      deferredUpdatesInterval: 10000,
      pausesUpdatesAutomatically: false,
      activityType: Location.ActivityType.AutomotiveNavigation,
      showsBackgroundLocationIndicator: true,
      foregroundService: {
        notificationTitle: 'Parallel Drive',
        notificationBody: 'Sharing your location with your drive partner while you drive.',
        notificationColor: '#1B46F5',
      },
    });
    bgOptionsAppliedThisProcess = true;
    if (isStale()) {
      // Already inside the exclusive section: call the locked body.
      await stopBackgroundUpdatesLocked(bgTrackingGen);
    }
  } catch (err) {
    console.warn('[location] background updates unavailable:', (err as Error).message);
  }
}

/** Stop background updates and forget the persisted drive identity. */
function stopBackgroundUpdates(): Promise<void> {
  const gen = bgTrackingGen;
  return runBgExclusive(() => stopBackgroundUpdatesLocked(gen));
}

/**
 * A newer generation only protects the task when it belongs to a
 * newer STARTED drive. A newer stop (CLEAR_SESSION racing the end
 * button) must not turn this stop into a no-op: the caller awaits it
 * before clearing the persisted session (F3), so it has to have
 * actually stopped the task.
 */
function supersededByNewerDrive(gen: number): boolean {
  return bgTrackingGen !== gen && isTrackingActive;
}

async function stopBackgroundUpdatesLocked(gen: number): Promise<void> {
  if (supersededByNewerDrive(gen)) return;
  try {
    const started = await Location.hasStartedLocationUpdatesAsync(BACKGROUND_LOCATION_TASK).catch(
      () => false
    );
    // A newer drive started while we were stopping: its background
    // updates and persisted identity are not ours to remove.
    if (supersededByNewerDrive(gen)) return;
    if (started) {
      await Location.stopLocationUpdatesAsync(BACKGROUND_LOCATION_TASK).catch(() => {});
    }
  } catch {
    // best-effort
  }
  if (!supersededByNewerDrive(gen)) {
    await AsyncStorage.multiRemove([
      BG_SESSION_KEY,
      BG_USER_KEY,
      BG_MISSING_KEY,
      BG_LAST_PERSIST_KEY,
    ]).catch(() => {});
  }
}

/**
 * Request foreground location permissions.
 * Returns true if granted.
 */
export async function requestLocationPermission(): Promise<boolean> {
  const { status } = await Location.requestForegroundPermissionsAsync();
  return status === 'granted';
}

/**
 * Start streaming location updates using watchPositionAsync (event-driven).
 * This is more accurate and battery-efficient than setInterval + getCurrentPositionAsync.
 *
 * - Upserts own row in session_locations (RLS-protected)
 * - Broadcasts raw coords on Realtime channel (partner calculates proximity locally)
 *
 * PRIVACY: raw coords are only ever stored in our own RLS row and broadcast over
 * an encrypted Supabase Realtime channel. Partner sees only distance/direction/ETA.
 */
export function startLocationTracking(
  sessionId: string,
  userId: string,
  channel: RealtimeChannel | null,
  onLocationUpdate?: (coords: RichCoords) => void,
  force = false,
  sharing = true
): void {
  if (!sessionId || !userId || (sharing && !channel)) {
    console.warn('[location] startLocationTracking skipped: missing sessionId, userId, or channel');
    return;
  }

  if (onLocationUpdate) {
    currentLocationCallback = onLocationUpdate;
  }

  // Idempotence: session reconcile re-calls this on every Realtime
  // (re)subscription, and the app recreates its channel during session
  // setup. Restarting the native watcher on any of those made the Android
  // status-bar location icon blink off/on, because the icon only shows
  // while an app holds an active location request. The watcher keys on
  // session + user ONLY; the channel is resolved live at send time (see
  // setChannelProvider), so channel churn never touches the watcher.
  if (
    !force &&
    isTrackingActive &&
    activeTrackingArgs &&
    activeTrackingArgs.sessionId === sessionId &&
    activeTrackingArgs.userId === userId &&
    activeTrackingArgs.sharing === sharing
  ) {
    if (channel) activeTrackingArgs.fallbackChannel = channel;
    return;
  }

  activeTrackingArgs = { sessionId, userId, fallbackChannel: channel, sharing };

  // Clear any stale subscription but preserve the callback. Done
  // synchronously (not via the async stop) so the generation bump
  // below is the single point that invalidates the old watcher.
  if (locationSubscription) {
    locationSubscription.remove();
    locationSubscription = null;
  }
  if (watchRetryTimer) {
    clearTimeout(watchRetryTimer);
    watchRetryTimer = null;
  }
  const generation = ++watcherGeneration;
  isTrackingActive = true;

  // Background layer: keeps sharing (and the process, hence music)
  // alive when the app is minimised or the phone is locked. Guarded
  // internally — declining the permission just skips it. Local-only
  // (waiting solo) never starts it: there is nobody to share with,
  // and no foreground-service notification should claim otherwise.
  if (sharing) {
    void ensureBackgroundUpdates(sessionId, userId);
  } else {
    cancelPendingLocationWrites();
    void stopBackgroundUpdates();
  }

  // Start watching — High accuracy engages GPS provider for real driving & emulators.
  // During turn-by-turn navigation we switch to BestForNavigation at a 1s cadence:
  // at 50 km/h the standard 4s cadence moves ~55m between fixes, enough to overshoot a turn.
  // distanceInterval 0 in BOTH modes: a positive gate suppresses
  // fixes until the phone has moved that far from the last
  // DELIVERED fix, so walking pace, crawling traffic, or a slow
  // emulator route left the navigation puck frozen between 5m
  // hops. The 1s timeInterval is the cadence; reducer coalescing
  // (<3m within 2s) and broadcast cadence gate render/network cost.
  Location.watchPositionAsync(
    navigationMode
      ? { accuracy: Location.Accuracy.BestForNavigation, timeInterval: 1000, distanceInterval: 0 }
      : { accuracy: Location.Accuracy.High, timeInterval: 4000, distanceInterval: 0 },
    async (location) => {
      if (!isTrackingActive || generation !== watcherGeneration) return;
      noteOwnFixDelivered();
      const { latitude, longitude, heading, speed, accuracy } = location.coords;
      const takenAtMs = fixTakenAtMs(location.timestamp);

      if (currentLocationCallback) {
        try {
          // Heading/speed/accuracy used to be discarded here, which silently disabled
          // camera bearing, speed-adaptive maneuver thresholds and GPS-quality filtering
          // in every consumer. Pass them through.
          currentLocationCallback({
            latitude,
            longitude,
            heading: heading != null && heading >= 0 ? heading : null,
            speed: speed != null && speed >= 0 ? speed : null,
            accuracy: accuracy ?? null,
            mocked: location.mocked,
          });
        } catch (updateErr) {
          console.warn('[location] onLocationUpdate callback error:', updateErr);
        }
      }

      // Local-only (waiting solo): the callback above is the whole
      // job — no broadcast, no durable write, no network at all.
      if (!sharing) return;

      // Realtime is the hot path. Persist only every 15s; proximity updates still
      // travel every 4s (or after 10m) without paying a database write each time.
      const writes: Promise<unknown>[] = [];

      try {
        const liveChannel = resolveChannel();
        if (
          liveChannel &&
          cadenceAllowsBroadcast(
            latitude,
            longitude,
            speed != null && speed >= 0 ? speed : null
          )
        ) {
          writes.push(
            liveChannel.send({
              type: 'broadcast',
              event: 'location_update',
              payload: {
                userId,
                latitude,
                longitude,
                timestamp: takenAtMs,
                mocked: location.mocked === true,
                // Accuracy travels with the fix so the receiver can
                // weight it in its proximity smoothing — a 5m GPS fix
                // and a 60m cell fix must not move the quoted
                // distance by the same amount.
                accuracy: accuracy ?? null,
                // PR #42: speed/heading for receiver dead reckoning,
                // same message — zero extra counted messages.
                speed: speed != null && speed >= 0 ? speed : null,
                heading: heading != null && heading >= 0 ? heading : null,
              },
            })
          );
        }
      } catch (sendErr) {
        console.warn('[location] broadcast send skipped:', sendErr);
      }

      if (Date.now() - lastPersistedAt >= 15_000) {
        lastPersistedAt = Date.now();
        // Durable write goes through the shared writer (one retry
        // on failure) and is NOT part of the broadcast batch: a
        // slow database must never delay the realtime send.
        void persistSessionLocation(sessionId, userId, latitude, longitude, takenAtMs);
      }

      await Promise.allSettled(writes);
    }
  ).then((sub) => {
    if (!isTrackingActive || generation !== watcherGeneration) {
      // Stopped or superseded while the promise was pending: this
      // subscription removes ITSELF — never the current watcher's.
      sub.remove();
      return;
    }
    if (locationSubscription && locationSubscription !== sub) {
      locationSubscription.remove();
    }
    locationSubscription = sub;
  }).catch((err) => {
    console.warn('[location] watchPositionAsync failed:', (err as Error).message);
    // Bounded retry: without it one native rejection froze own
    // location (puck/camera/progress/off-route) for the whole
    // drive. Any delivered fix resets the attempt count.
    if (
      generation !== watcherGeneration ||
      !isTrackingActive ||
      watchRetryAttempts >= WATCH_RETRY_MAX
    ) {
      return;
    }
    watchRetryAttempts += 1;
    const delayMs = 2_000 * watchRetryAttempts;
    watchRetryTimer = setTimeout(() => {
      watchRetryTimer = null;
      if (generation !== watcherGeneration || !isTrackingActive) return;
      startLocationTracking(
        sessionId,
        userId,
        activeTrackingArgs?.fallbackChannel ?? channel,
        undefined,
        true,
        sharing
      );
    }, delayMs);
  });

  // Emit one fix immediately. The watch callback alone can leave a
  // stationary partner invisible at drive start (Android treats
  // timeInterval as a hint), so the partner marker never appeared until
  // they had already driven off.
  Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High })
    .then((loc) => {
      if (!isTrackingActive || generation !== watcherGeneration) return;
      noteOwnFixDelivered();
      const { latitude, longitude, heading, speed, accuracy } = loc.coords;
      if (currentLocationCallback) {
        try {
          currentLocationCallback({
            latitude,
            longitude,
            heading: heading != null && heading >= 0 ? heading : null,
            speed: speed != null && speed >= 0 ? speed : null,
            accuracy: accuracy ?? null,
            mocked: loc.mocked,
          });
        } catch {
          // callback errors are logged inside the watch path; ignore here
        }
      }
      if (!sharing) return;
      try {
        const liveChannel = resolveChannel();
        if (liveChannel) {
          Promise.resolve(
            liveChannel.send({
              type: 'broadcast',
              event: 'location_update',
              payload: {
                userId,
                latitude,
                longitude,
                timestamp: fixTakenAtMs(loc.timestamp),
                mocked: loc.mocked === true,
                accuracy: accuracy ?? null,
              },
            })
          ).catch(() => {});
        }
      } catch {
        // channel not ready yet — the watch ticks will follow
      }
    })
    .catch(() => {
      // No one-shot fix available; watch ticks will follow when they come.
    });
}

/**
 * Switch the active watcher between normal drive cadence (4s, High accuracy)
 * and navigation cadence (1s, BestForNavigation). No-op if tracking isn't running.
 */
export function setNavigationMode(enabled: boolean): void {
  if (navigationMode === enabled) return;
  navigationMode = enabled;
  if (isTrackingActive && activeTrackingArgs) {
    const { sessionId, userId, fallbackChannel, sharing } = activeTrackingArgs;
    // Force: the cadence genuinely changes here, so a watcher restart is
    // intended (this is the one legitimate restart besides start/stop).
    startLocationTracking(sessionId, userId, fallbackChannel, undefined, true, sharing);
  }
}

/**
 * Stop the location watcher.
 * Call on session end or component unmount.
 */
export async function stopLocationTracking(clearCallback = true): Promise<void> {
  isTrackingActive = false;
  lastPersistedAt = 0;
  // Invalidate any pending watcher/one-shot/retry from before this
  // stop; a drive started after this point bumps the generation
  // again and is untouched by the cleanup below (R2-9).
  const stopWatcherGen = ++watcherGeneration;
  if (watchRetryTimer) {
    clearTimeout(watchRetryTimer);
    watchRetryTimer = null;
  }
  if (clearCallback) {
    const stopGen = ++bgTrackingGen;
    cancelPendingLocationWrites();
    lastBackgroundPersistAt = 0;
    // Full stop: background updates end with the drive, and the stop
    // is AWAITED (audit F3) — an unawaited stop raced drive-end
    // cleanup, leaving the headless task alive to write GPS after
    // the session ended. The internal restart path
    // (clearCallback=false) must NOT stop them — the drive is still
    // running, only the watcher is being recreated.
    await stopBackgroundUpdates();
    // R2-9: a new drive may have started while the stop was awaited.
    // Its tracking state (callback, args, navigation mode, watcher)
    // is not this stop's to clear — only clean up if nothing newer
    // has begun.
    if (bgTrackingGen !== stopGen || isTrackingActive) return;
    // Full stop only — the internal restart path (clearCallback=false) must preserve
    // navigation mode so setNavigationMode() can re-create the watcher with it applied.
    navigationMode = false;
    cadenceContext = { partnerGapM: null, meeting: false, screenOn: true, quality: 'live' };
    lastBroadcastAtMs = 0;
    lastBroadcastPos = null;
    lastOwnFixAtMs = 0;
    watchRetryAttempts = 0;
    currentLocationCallback = null;
    activeTrackingArgs = null;
  }
  // Only remove the subscription this stop owns: if a newer drive
  // started while the background stop was awaited, its watcher is
  // not ours to kill (its generation is newer than stopWatcherGen).
  if (watcherGeneration === stopWatcherGen && locationSubscription) {
    locationSubscription.remove();
    locationSubscription = null;
  }
}

/**
 * Foreground-return repair (background-hours): an OEM may have
 * killed the background task while the app was minimised even
 * though the process survived. Re-ensure it (idempotent; the
 * serialised ensure restarts a dead task and no-ops a live one)
 * and take one immediate own fix so my puck + the partner's view
 * of me are current within a second instead of waiting for the
 * watcher's next tick. Cost per return: 1 broadcast + 1 durable
 * upsert, bounded.
 */
export function refreshLocationSharingOnForeground(): void {
  if (!isTrackingActive || !activeTrackingArgs) return;
  const { sessionId, userId, sharing } = activeTrackingArgs;
  if (sharing) void ensureBackgroundUpdates(sessionId, userId);
  Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High })
    .then((loc) => {
      if (!isTrackingActive || activeTrackingArgs?.sessionId !== sessionId) return;
      noteOwnFixDelivered();
      const { latitude, longitude, heading, speed, accuracy } = loc.coords;
      try {
        currentLocationCallback?.({
          latitude,
          longitude,
          heading: heading != null && heading >= 0 ? heading : null,
          speed: speed != null && speed >= 0 ? speed : null,
          accuracy: accuracy ?? null,
          mocked: loc.mocked,
        });
      } catch {
        // callback errors are logged in the watch path
      }
      // Local-only (waiting solo): own puck refreshed, nothing sent.
      if (!sharing) return;
      const liveChannel = resolveChannel();
      if (liveChannel) {
        Promise.resolve(
          liveChannel.send({
            type: 'broadcast',
            event: 'location_update',
            payload: {
              userId,
              latitude,
              longitude,
              timestamp: fixTakenAtMs(loc.timestamp),
              mocked: loc.mocked === true,
              accuracy: accuracy ?? null,
              speed: speed != null && speed >= 0 ? speed : null,
              heading: heading != null && heading >= 0 ? heading : null,
            },
          })
        ).catch(() => {});
      }
      lastPersistedAt = Date.now();
      void persistSessionLocation(
        sessionId,
        userId,
        latitude,
        longitude,
        fixTakenAtMs(loc.timestamp)
      );
    })
    .catch(() => {
      // No one-shot fix; watcher + background task ticks follow.
    });
}

/**
 * Get current location once (for initial dispatch to state).
 * Returns null if permissions are missing or location is unavailable.
 */
export async function getCurrentLocation(): Promise<{
  latitude: number;
  longitude: number;
} | null> {
  try {
    const loc = await Location.getCurrentPositionAsync({
      accuracy: Location.Accuracy.High,
    });
    return { latitude: loc.coords.latitude, longitude: loc.coords.longitude };
  } catch {
    return null;
  }
}
