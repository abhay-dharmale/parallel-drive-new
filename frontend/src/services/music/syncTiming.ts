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
  receiverPath: PlaybackPathKind | null | undefined,
  clockRttMs?: number | null,
  jitterMs?: number | null
): number {
  const need = Math.max(
    PATH_START_NEED_MS[senderPath],
    receiverPath ? PATH_START_NEED_MS[receiverPath] : PATH_START_NEED_MS.youtube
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

export class ClockOffsetEstimator {
  private samples: ClockSample[] = [];

  add(sample: ClockSample): void {
    if (!Number.isFinite(sample.rttMs) || !Number.isFinite(sample.offsetMs)) return;
    this.samples.push(sample);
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

  /** RTT spread across the window; 0 with fewer than 3 samples. */
  jitterMs(): number {
    if (this.samples.length < 3) return 0;
    const sorted = [...this.samples].map((s) => s.rttMs).sort((a, b) => a - b);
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
 * (400/600ms) and widens toward the research ceiling (~1.5s) only
 * as measured jitter grows — on a jittery link, chasing sub-second
 * offsets with seeks causes more audible damage than the offset.
 */
export type DriftAction =
  | { kind: 'none' }
  | { kind: 'nudge'; rate: number }
  | { kind: 'seek' };

export const NATIVE_NUDGE_MIN_MS = 120;
export const NATIVE_SEEK_MS = 900;
export const MAX_NUDGE_RATE_DELTA = 0.02;

export function driftCorrection(args: {
  source: string | null | undefined;
  /** Signed: target − local. Positive = local is behind. */
  signedDriftMs: number;
  jitterMs?: number | null;
}): DriftAction {
  const drift = args.signedDriftMs;
  if (!Number.isFinite(drift)) return { kind: 'none' };
  const abs = Math.abs(drift);
  const jitter =
    typeof args.jitterMs === 'number' && Number.isFinite(args.jitterMs)
      ? Math.max(0, args.jitterMs)
      : 0;

  if (args.source === 'youtube' || args.source === 'spotify') {
    const baseBand = args.source === 'youtube' ? 400 : 600;
    const band = Math.min(1500, baseBand + Math.round(jitter * 0.75));
    return abs > band ? { kind: 'seek' } : { kind: 'none' };
  }

  // Native (Audius and Spotify tracks delegated to the native player).
  if (abs > NATIVE_SEEK_MS) return { kind: 'seek' };
  if (abs <= NATIVE_NUDGE_MIN_MS) return { kind: 'none' };
  // Rate proportional to drift: close 900ms over ~45s at max delta,
  // 150ms over ~50s at min delta — gentle, inaudible, convergent.
  const delta = Math.min(
    MAX_NUDGE_RATE_DELTA,
    Math.max(0.003, abs / 45_000)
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
