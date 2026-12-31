/**
 * syncTiming.ts — scheduled-start margin math (PR #35). Pure logic.
 *
 * The handshake used a fixed 1000ms margin for every provider pair,
 * and ensureFreshClock could block the music_ready handler for two
 * serial clock-sample round-trips before the start instant was even
 * computed — together that was most of the felt invite→sound delay
 * once both devices were prepared. The margin only has to cover:
 * broadcast delivery to the partner + each player's own start work
 * (native play ≈ instant, Connect = one cloud PUT + device wake,
 * YouTube = WebView bridge seek/play). So it is sized per path, with
 * a bounded allowance for measured clock-sample RTT, instead of one
 * worst-case number for everyone.
 */

export type PlaybackPathKind = 'native' | 'connect' | 'youtube';

const PATH_START_NEED_MS: Record<PlaybackPathKind, number> = {
  // expo-audio play() on a prepared, paused player.
  native: 450,
  // PUT /me/player/play → Spotify cloud → device. Device was
  // pre-armed (transfer) in prepare(), so this is one round-trip.
  connect: 750,
  // postMessage bridge seek + iframe play; the slowest starter.
  youtube: 950,
};

export function startMarginMs(
  senderPath: PlaybackPathKind,
  receiverPath:
    | PlaybackPathKind
    | readonly PlaybackPathKind[]
    | null
    | undefined,
  clockRttMs?: number | null,
  jitterMs?: number | null
): number {
  // Group start (Phase 3A): the margin must cover the SLOWEST
  // starter in the ready set, not the first receiver who readied.
  // An empty/unknown set keeps the old worst-case (YouTube) need.
  const receiverPaths: readonly PlaybackPathKind[] = Array.isArray(receiverPath)
    ? receiverPath
    : receiverPath
      ? [receiverPath]
      : [];
  const need = Math.max(
    PATH_START_NEED_MS[senderPath],
    ...(receiverPaths.length > 0
      ? receiverPaths.map((path) => PATH_START_NEED_MS[path])
      : [PATH_START_NEED_MS.youtube])
  );
  // Half the measured RTT is the one-way broadcast allowance, capped
  // so a single bad sample cannot re-inflate the margin to seconds.
  const rttAllowance =
    typeof clockRttMs === 'number' && Number.isFinite(clockRttMs)
      ? Math.min(250, Math.max(0, Math.round(clockRttMs / 2)))
      : 100;
  // PR #42: jitter-aware margin. RTT says how slow the link is on
  // its best sample; jitter (spread across the estimator window)
  // says how much delivery varies. A weak, variable link gets a
  // larger lead so the start instant is still in the future when
  // the broadcast lands — bounded so a bad link cannot push the
  // felt start delay past ~1.9s total.
  const jitterAllowance =
    typeof jitterMs === 'number' && Number.isFinite(jitterMs)
      ? Math.min(700, Math.max(0, Math.round(jitterMs)))
      : 0;
  return need + rttAllowance + jitterAllowance;
}

/**
 * Play-command → audible latency per path (device test 2026-12-27:
 * ~2s apart). Both timers used to fire AT startAtServerMs and only
 * then call playPreparedAudio, so the pair skew was simply the
 * difference of the two players' start latencies: native play() is
 * near-instant, Spotify Connect is a cloud PUT + device wake, and
 * YouTube is a WebView bridge seek + play + buffer. The margin only
 * guaranteed the broadcast arrived in time; nothing compensated the
 * slow starter. Each device now fires its own play command this
 * early so AUDIBLE start lands on the shared instant. Values are
 * deliberately mid-range: over-leading starts a device early, which
 * the settling drift policy then trims.
 */
const PATH_START_LEAD_MS: Record<PlaybackPathKind, number> = {
  native: 60,
  connect: 500,
  youtube: 550,
};

export function startLeadMs(path: PlaybackPathKind): number {
  return PATH_START_LEAD_MS[path];
}

/** Delay from now (server clock) until this device should FIRE play. */
export function scheduledFireDelayMs(
  startAtServerMs: number,
  nowServerMs: number,
  path: PlaybackPathKind
): number {
  return Math.max(0, startAtServerMs - startLeadMs(path) - nowServerMs);
}

/**
 * Position to command when firing at fireNowServerMs: firing on time
 * (startAt − lead) starts exactly at target; firing late advances
 * the position by the lateness beyond the lead, capped like the old
 * overshoot compensation.
 */
export function scheduledPlayPositionMs(
  targetPositionMs: number,
  startAtServerMs: number,
  fireNowServerMs: number,
  path: PlaybackPathKind
): number {
  const lateMs = Math.max(0, fireNowServerMs + startLeadMs(path) - startAtServerMs);
  return targetPositionMs + Math.min(lateMs, 5000);
}

/**
 * Seek-command → position-applied latency, for drift correction.
 * Seeking to the authority's position *now* lands behind by the
 * seek latency (YouTube bridge seek + rebuffer, Connect PUT +
 * device), and that residue sat inside the dead-band forever.
 * Aim ahead by the expected latency instead.
 */
export function seekLeadMs(source: string | null | undefined): number {
  if (source === 'youtube') return 300;
  if (source === 'spotify') return 400;
  return 30;
}

/**
 * How far a stopped player may sit from the shared position before it is
 * moved there. Moving a native player while it is silent costs nothing
 * heard, and every ms left over is heard as echo after the resume.
 */
export function alignToleranceMs(path: PlaybackPathKind): number {
  return path === 'native' ? 40 : 600;
}

/**
 * Notice given before a shared resume. When every car uses the native
 * player it is sized to the link like a start; otherwise a receiver's
 * player is unknown here and the slowest (YouTube) decides.
 */
export function resumeMarginMs(
  allNative: boolean,
  clockRttMs?: number | null,
  jitterMs?: number | null
): number {
  return allNative ? Math.min(900, startMarginMs('native', 'native', clockRttMs, jitterMs)) : 900;
}

/** Behind by less than this after a stall: drift correction handles it. */
const STALL_CATCH_UP_MS = 400;
/** Longer than this, another car leads by now. */
const STALL_MAX_MS = 15_000;

export type StallDecision =
  | { kind: 'send' }
  | { kind: 'hold' }
  | { kind: 'catch-up'; positionMs: number };

/**
 * Guards the leading phone's position ticks. If its own playback stalls
 * (weak network, a phone call), its frozen position must not pull every
 * other car back: it goes quiet, and rejoins where the group is.
 */
export class AuthorityStallGuard {
  private last: { positionMs: number; atMs: number; key: string } | null = null;
  private stalled = false;

  /** `key` changes with every start, pause or seek the driver makes. */
  read(now: { running: boolean; positionMs: number; nowMs: number; key: string }): StallDecision {
    if (this.last && this.last.key !== now.key) {
      this.last = null;
      this.stalled = false;
    }
    if (!now.running) {
      this.stalled = true;
      return { kind: 'hold' };
    }
    const { last, stalled } = this;
    this.stalled = false;
    if (last && stalled) {
      const gapMs = now.nowMs - last.atMs;
      const groupMs = last.positionMs + gapMs;
      if (gapMs <= STALL_MAX_MS && groupMs - now.positionMs > STALL_CATCH_UP_MS) {
        this.last = { positionMs: groupMs, atMs: now.nowMs, key: now.key };
        return { kind: 'catch-up', positionMs: groupMs };
      }
    }
    this.last = { positionMs: now.positionMs, atMs: now.nowMs, key: now.key };
    return { kind: 'send' };
  }
}

/**
 * NTP-style clock offset estimator (PR #42, research item 3;
 * Jellyfin SyncPlay pattern). Keeps a sliding window of the last
 * 8 samples and picks the minimum-RTT one — the least-queued,
 * most symmetric exchange, hence the offset with the smallest
 * asymmetry error. Jitter is the window's RTT spread (p90-ish:
 * second-worst minus best, so one outlier cannot dominate).
 */
export interface ClockSample {
  rttMs: number;
  offsetMs: number;
  atMs: number;
}

export const CLOCK_WINDOW_SIZE = 8;
export const CLOCK_SAMPLE_MAX_AGE_MS = 6 * 60 * 1000;

export class ClockOffsetEstimator {
  private samples: ClockSample[] = [];

  add(sample: ClockSample): void {
    if (!Number.isFinite(sample.rttMs) || !Number.isFinite(sample.offsetMs)) return;
    this.samples.push(sample);
    // Drop samples far behind the newest: at the 90s refresh cadence
    // an 8-sample window spans ~12 minutes, and a lucky low-RTT
    // sample from then carries a stale offset while its RTT spread
    // inflates jitter (hence margins and drift dead-bands) long
    // after the link calmed down.
    if (Number.isFinite(sample.atMs)) {
      this.samples = this.samples.filter(
        (x) => !Number.isFinite(x.atMs) || sample.atMs - x.atMs <= CLOCK_SAMPLE_MAX_AGE_MS
      );
    }
    if (this.samples.length > CLOCK_WINDOW_SIZE) {
      this.samples.splice(0, this.samples.length - CLOCK_WINDOW_SIZE);
    }
  }

  get size(): number {
    return this.samples.length;
  }

  /** Minimum-RTT sample, or null when the window is empty. */
  best(): ClockSample | null {
    let best: ClockSample | null = null;
    for (const s of this.samples) {
      if (!best || s.rttMs < best.rttMs) best = s;
    }
    return best;
  }

  offsetMs(): number | null {
    return this.best()?.offsetMs ?? null;
  }

  rttMs(): number | null {
    return this.best()?.rttMs ?? null;
  }

  /** RTT spread across the most recent samples; 0 with fewer than 3. */
  jitterMs(): number {
    // Recent 4 only: jitter must describe the link NOW (it sizes the
    // start margin and drift dead-band), not the worst minute of the
    // last twelve.
    const recent = this.samples.slice(-4);
    if (recent.length < 3) return 0;
    const sorted = [...recent].map((s) => s.rttMs).sort((a, b) => a - b);
    const high = sorted[sorted.length - 2]; // second-worst: outlier-resistant
    return Math.max(0, high - sorted[0]);
  }
}

/**
 * Per-source drift policy (PR #42, research item 4).
 *
 * Audius/native: small drift is inaudibly rate-nudged (≤0.5% per
 * SyncPlay research; we allow up to 2% briefly for larger small
 * drift — still pitch-corrected), large drift seeks.
 * YouTube/Spotify: no reliable rate control, so a dead-band then
 * seek. The dead-band starts at the device-verified bands
 * (400/600ms) and widens toward a 900ms cap only
 * as measured jitter grows — on a jittery link, chasing sub-second
 * offsets with seeks causes more audible damage than the offset.
 */
export type DriftAction =
  | { kind: 'none' }
  | { kind: 'nudge'; rate: number }
  | { kind: 'seek' };

/** A nudge starts above this and runs on until the gap is really closed. */
export const NATIVE_NUDGE_MIN_MS = 100;
const NATIVE_NUDGE_STOP_MS = 30;
export const NATIVE_SEEK_MS = 900;
export const MAX_NUDGE_RATE_DELTA = 0.02;

export const SETTLING_WINDOW_MS = 12_000;

export function driftCorrection(args: {
  source: string | null | undefined;
  /** Signed: target − local. Positive = local is behind. */
  signedDriftMs: number;
  jitterMs?: number | null;
  /**
   * True for the first SETTLING_WINDOW_MS after a start/resume, when
   * the offset is mostly start-latency residue rather than steady
   * drift: converge hard (seek >600ms native, tighter bands for
   * YouTube/Spotify) instead of letting ~1-2s sit audible while a
   * 2% nudge or a jitter-widened dead-band takes its time.
   */
  settling?: boolean;
  /** A nudge is running: finish it instead of stopping at the edge. */
  nudging?: boolean;
}): DriftAction {
  const drift = args.signedDriftMs;
  if (!Number.isFinite(drift)) return { kind: 'none' };
  const abs = Math.abs(drift);
  const jitter =
    typeof args.jitterMs === 'number' && Number.isFinite(args.jitterMs)
      ? Math.max(0, args.jitterMs)
      : 0;

  if (args.source === 'youtube' || args.source === 'spotify') {
    const baseBand = args.settling
      ? args.source === 'youtube'
        ? 250
        : 350
      : args.source === 'youtube'
        ? 400
        : 600;
    // Jitter widening capped at 900ms (was 1.5s): with seek-lead
    // compensation a correction now lands on target, so the old
    // research ceiling mostly protected a ~1s+ audible offset from
    // ever being fixed. Settling ignores jitter widening entirely —
    // the first seconds are exactly when the offset is real.
    const band = args.settling
      ? baseBand
      : Math.min(900, baseBand + Math.round(jitter * 0.75));
    return abs > band ? { kind: 'seek' } : { kind: 'none' };
  }

  // Native (Audius and Spotify tracks delegated to the native player).
  const seekMs = args.settling ? 600 : NATIVE_SEEK_MS;
  if (abs > seekMs) return { kind: 'seek' };
  if (abs <= (args.nudging ? NATIVE_NUDGE_STOP_MS : NATIVE_NUDGE_MIN_MS)) return { kind: 'none' };
  // Rate proportional to drift, converging in ~20s (was ~45s: a
  // 900ms residue stayed clearly audible for most of a minute).
  // Still capped at 2% and pitch-corrected.
  const delta = Math.min(
    MAX_NUDGE_RATE_DELTA,
    Math.max(0.015, abs / 20_000)
  );
  return { kind: 'nudge', rate: drift > 0 ? 1 + delta : 1 - delta };
}

/** Classify the loaded track's real start path from provider state. */
export function playbackPathKind(active: {
  source?: string;
  audioUrl?: string;
  youtubeVideoId?: string;
} | null | undefined): PlaybackPathKind {
  if (!active) return 'native';
  if (active.source === 'youtube' || active.youtubeVideoId) return 'youtube';
  if (active.source === 'spotify' && !active.audioUrl) return 'connect';
  return 'native';
}

/**
 * Whether a clock offset is fresh enough to schedule a start without
 * blocking on a re-sync. Phone clock drift over minutes is tens of
 * milliseconds — far below the start margin — while a blocking
 * re-sync costs whole round-trips of felt delay. Only a missing or
 * genuinely old offset (>5 min, e.g. first start of a drive or after
 * a long backgrounding) is worth blocking for; anything in between
 * refreshes in the background (the 90s interval already does).
 */
export function clockOffsetUsable(
  lastSyncAtMs: number,
  nowMs: number,
  maxAgeMs = 5 * 60 * 1000
): boolean {
  return lastSyncAtMs > 0 && nowMs - lastSyncAtMs <= maxAgeMs;
}

/**
 * One clock sample from a request/response exchange (NTP four-
 * timestamp form). t0/t3 are local send/receive; serverReceivedAtMs/
 * serverSentAtMs are the server's receive/send stamps.
 *
 * The /time endpoint used to stamp only AFTER auth verification and a
 * membership query, and the client assumed that stamp sat at the RTT
 * midpoint. Server processing (token verify + DB, ~50–300ms and
 * varying per request) was therefore counted as network delay: the
 * offset was biased by half the processing time, differently on each
 * device, and min-RTT selection favoured fast-auth samples rather than
 * symmetric ones. With both server stamps the processing time is
 * removed exactly: rtt is pure network time and the offset is the
 * standard NTP estimate. Legacy responses (one stamp) keep the old
 * midpoint math so a client never breaks against an older backend.
 */
export function clockSampleFromExchange(args: {
  t0: number;
  t3: number;
  serverSentAtMs: number;
  serverReceivedAtMs?: number | null;
}): { rttMs: number; offsetMs: number } | null {
  const { t0, t3, serverSentAtMs } = args;
  if (![t0, t3, serverSentAtMs].every(Number.isFinite) || t3 < t0) return null;
  const received = args.serverReceivedAtMs;
  if (typeof received === 'number' && Number.isFinite(received) && received <= serverSentAtMs) {
    const processing = serverSentAtMs - received;
    const rttMs = Math.max(0, t3 - t0 - processing);
    const offsetMs = Math.round((received - t0 + (serverSentAtMs - t3)) / 2);
    return { rttMs, offsetMs };
  }
  const rttMs = t3 - t0;
  return { rttMs, offsetMs: Math.round(serverSentAtMs + rttMs / 2 - t3) };
}

/**
 * Background clock refresh cadence (request-rate reduction). The
 * offset only needs to stay inside clockOffsetUsable's 5-minute bound
 * so a start never blocks on a re-sync; 90s is kept while music is
 * loaded (drift correction leans on it), 240s otherwise.
 */
export const CLOCK_REFRESH_ACTIVE_MS = 90_000;
export const CLOCK_REFRESH_IDLE_MS = 240_000;

export function clockRefreshIntervalMs(musicLoaded: boolean): number {
  return musicLoaded ? CLOCK_REFRESH_ACTIVE_MS : CLOCK_REFRESH_IDLE_MS;
}

/**
 * Samples per sync: a warm-up (absorbs the cold function / first token
 * fetch) plus two measured samples only while the estimator window is
 * empty; afterwards one sample tops up the 8-sample window.
 */
export function clockSamplesNeeded(windowSize: number): { warmUp: boolean; measured: number } {
  return windowSize === 0 ? { warmUp: true, measured: 2 } : { warmUp: false, measured: 1 };
}
