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
  clockRttMs?: number | null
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
  return need + rttAllowance;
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
