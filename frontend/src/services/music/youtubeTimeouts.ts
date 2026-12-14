/**
 * youtubeTimeouts.ts — single source of truth for every YouTube
 * playback-start budget.
 *
 * The cold-start defect (emulator, v1.0.27): the first YouTube tap
 * failed with "The video did not start" because the budgets
 * disagreed — the host's ready watchdog allowed a 22s cold WebView
 * boot, but cueVideo gave up after 8s and MusicTab's attempt race
 * after 12s, so the cue expired before the iframe ever reported
 * ready. Every layer now derives its budget from the constants
 * here, with the invariant:
 *
 *   cue budget  <=  ready window  <  prepare budget  <  attempt budget
 *
 * so no outer layer ever gives up before the layer inside it.
 */

/** Cold Android WebView sandbox startup can exceed 12s on first load. */
export const YT_COLD_READY_WINDOW_MS = 22000;
/** Warm reload (iframe was ready once this session). */
export const YT_WARM_READY_WINDOW_MS = 12000;
/** Cue confirmation budget once the iframe is already ready. */
export const YT_WARM_CUE_MS = 5000;
/** confirmPlayStarted window after the play command (forgiving). */
export const YT_CONFIRM_PLAY_MS = 8000;
/** Bridge registration wait in prepare() (host mounts on selection). */
export const YT_BRIDGE_WAIT_MS = 3000;

export function ytReadyWindowMs(hasEverBeenReady: boolean): number {
  return hasEverBeenReady ? YT_WARM_READY_WINDOW_MS : YT_COLD_READY_WINDOW_MS;
}

/**
 * Budget for one cueVideo wait. When the iframe is not ready yet the
 * cue must live for the REMAINING ready window (the watchdog owns
 * declaring player_not_ready), never a fixed short fuse. The floor
 * keeps a cue issued at the tail of the window from expiring
 * instantly; the watchdog/onError resolves it if boot truly failed.
 */
export function ytCueBudgetMs(opts: {
  iframeReady: boolean;
  hasEverBeenReady: boolean;
  readyWindowStartedAtMs: number | null;
  nowMs: number;
}): number {
  if (opts.iframeReady) return YT_WARM_CUE_MS;
  const windowMs = ytReadyWindowMs(opts.hasEverBeenReady);
  if (opts.readyWindowStartedAtMs == null) return windowMs;
  const remaining = opts.readyWindowStartedAtMs + windowMs - opts.nowMs;
  return Math.max(remaining, 1000);
}

/** prepare() budget: bridge wait + full ready window + margin. */
export function ytPrepareBudgetMs(cold: boolean): number {
  return YT_BRIDGE_WAIT_MS + ytReadyWindowMs(!cold) + 2000;
}

/**
 * MusicTab attempt race budget: prepare + play-confirm + margin, so
 * the UI never declares "taking too long" while the player is still
 * inside its own legitimate cold-start window.
 */
export function ytAttemptBudgetMs(cold: boolean): number {
  return ytPrepareBudgetMs(cold) + YT_CONFIRM_PLAY_MS + 2000;
}

/** Non-YouTube solo attempt budget (unchanged historical value). */
export const NON_YT_ATTEMPT_BUDGET_MS = 12000;

export function attemptBudgetMs(opts: { isYouTube: boolean; cold: boolean }): number {
  return opts.isYouTube ? ytAttemptBudgetMs(opts.cold) : NON_YT_ATTEMPT_BUDGET_MS;
}

/**
 * Pre-warm gate: mount the hidden host the first time the YouTube
 * tab is opened with a valid trending video to cue (play=false, no
 * autoplay), so the first tap is warm. Never in preview fixtures.
 */
export function shouldPrewarmYouTube(opts: {
  selectedSource: string;
  prewarmVideoId: string | null;
  preview: boolean;
}): boolean {
  return opts.selectedSource === 'youtube' && !opts.preview && Boolean(opts.prewarmVideoId);
}

/** One automatic retry, only for a cold cue failure. */
export function shouldRetryCue(opts: {
  cued: boolean;
  coldAtStart: boolean;
  alreadyRetried: boolean;
}): boolean {
  return !opts.cued && opts.coldAtStart && !opts.alreadyRetried;
}
