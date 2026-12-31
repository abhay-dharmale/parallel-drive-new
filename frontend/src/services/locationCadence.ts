/**
 * locationCadence.ts — adaptive location broadcast cadence
 * (PR #42, research item 2). Pure policy, no platform imports.
 *
 * Before: every GPS fix was broadcast — 1s/5m while navigating,
 * 4s/10m otherwise, regardless of speed, partner distance, screen
 * state or link quality. That is ~1.5 counted Supabase messages/s
 * per drive and the first ceiling we hit at scale.
 *
 * Now the local callback (own puck, navigation) still gets every
 * fix; only the BROADCAST is gated. Freshness is spent where it is
 * felt — partner close / meet / navigating — and saved where it is
 * not: parked, partner kilometres away, screen off, weak link
 * (dead reckoning on the receiver hides the gaps).
 *
 * Bounds: never faster than the old navigation cadence, never
 * slower than 15s while paired (staleness UI trips at 15s, so a
 * healthy link must always beat it).
 */

export type CadenceQuality = 'live' | 'weak' | 'offline';

export interface CadenceInputs {
  /** Own speed m/s; null when unknown (treated as moving). */
  speedMps: number | null;
  /** Distance to partner in metres; null when unknown. */
  partnerGapM: number | null;
  /** Turn-by-turn navigation active. */
  navigating: boolean;
  /** Meet mode (navigating to / via partner) — closest freshness. */
  meeting: boolean;
  /** App in foreground with screen on. */
  screenOn: boolean;
  quality: CadenceQuality;
}

export interface Cadence {
  /** Minimum ms between broadcasts. */
  minIntervalMs: number;
  /** Minimum metres moved since last broadcast (either gate opens). */
  minDisplacementM: number;
}

export const CADENCE_FLOOR_MS = 1_000;
export const CADENCE_CEILING_MS = 15_000;

export function locationCadence(input: CadenceInputs): Cadence {
  const speed = input.speedMps;
  const gap = input.partnerGapM;
  const parked = speed !== null && speed < 1.5;
  const close = gap !== null && gap <= 500;
  const near = gap !== null && gap <= 2_000;

  let minIntervalMs: number;
  let minDisplacementM: number;

  if (input.meeting || (input.navigating && close)) {
    // Meet / final approach: responsiveness is the product.
    minIntervalMs = 1_000;
    minDisplacementM = 5;
  } else if (parked) {
    // Parked: a heartbeat-class fix is plenty; displacement gate
    // still fires the moment they pull away.
    minIntervalMs = 15_000;
    minDisplacementM = 15;
  } else if (close) {
    minIntervalMs = 2_000;
    minDisplacementM = 10;
  } else if (near) {
    minIntervalMs = 4_000;
    minDisplacementM = 15;
  } else {
    // Partner far (>2 km) / unknown, navigating or not: nobody is
    // watching metre-level movement, so spend far fewer counted
    // messages (design audit decision 2). The 200 m displacement
    // gate is the real limiter at highway speed — 30 m fired about
    // every second; 200 m + the 8 s interval cap sends ~450/hr
    // instead of ~3,600/hr. Dead reckoning + proximity smoothing
    // carry the display; the 8 s interval still beats the 15 s
    // staleness line, and cadence tightens automatically as the
    // gap closes.
    minIntervalMs = 8_000;
    minDisplacementM = 200;
  }

  // Moving and far: 8 s in every state. Doubling it made the
  // background task, which gets a fix every 10 s, skip every other
  // one: 20 s apart, past the 15 s "live" limit.
  const farMoving = !input.meeting && !parked && !near;

  if (!input.screenOn && !input.meeting && !farMoving) {
    // Screen off: partner is glancing, not watching the puck glide.
    minIntervalMs = Math.min(CADENCE_CEILING_MS, minIntervalMs * 2);
    minDisplacementM *= 1.5;
  }
  if (input.quality !== 'live' && !input.meeting && !farMoving) {
    // Weak/offline link: fewer, larger-value sends; latest-wins.
    minIntervalMs = Math.min(CADENCE_CEILING_MS, Math.round(minIntervalMs * 1.5));
  }

  return {
    minIntervalMs: Math.max(
      CADENCE_FLOOR_MS,
      Math.min(CADENCE_CEILING_MS, minIntervalMs)
    ),
    minDisplacementM,
  };
}

/** Gate decision for one fix against the last broadcast. */
export function shouldBroadcastFix(args: {
  cadence: Cadence;
  nowMs: number;
  lastBroadcastAtMs: number;
  /** Metres from last broadcast position; null = no previous fix. */
  displacementM: number | null;
}): boolean {
  if (args.lastBroadcastAtMs <= 0 || args.displacementM === null) return true;
  if (args.nowMs - args.lastBroadcastAtMs >= args.cadence.minIntervalMs) return true;
  return args.displacementM >= args.cadence.minDisplacementM;
}

/**
 * Counted Supabase messages per drive-hour at a steady cadence:
 * each broadcast counts 1 send + 1 receiver = 2, two drivers.
 * Used for the before/after maths in the PR report.
 */
export function countedMessagesPerDriveHour(intervalMs: number): number {
  return Math.round((3_600_000 / intervalMs) * 2 * 2);
}
