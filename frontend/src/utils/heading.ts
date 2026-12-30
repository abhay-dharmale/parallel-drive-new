/**
 * heading.ts — which way is the phone actually facing?
 *
 * Pure logic, no sensors. The hook (hooks/useDeviceHeading) feeds
 * compass samples from expo-location's watchHeadingAsync (the OS
 * magnetometer+gyro fusion — the same heading Apple/Google Maps
 * use) plus GPS course/speed from the location fix, and this
 * module decides the one heading the puck arrow and the meet
 * arrow show:
 *
 *   moving fast (>= ~11 km/h)  GPS course wins — a phone in a
 *                              mount/pocket does not point where
 *                              the car goes, and course is exact.
 *   slow / stationary          compass wins — GPS course is
 *                              undefined standing still, and the
 *                              user asked: arrow faces exactly
 *                              where I am facing.
 *   compass unusable           GPS course if moving at all,
 *   (accuracy level 0:         else null (plain dot, no lying
 *    magnetic interference)    arrow).
 *
 * Compass samples are smoothed on the circle (359°→1° is +2°, not
 * −358°) with a deadband, so the arrow tracks a real turn fast
 * but does not jitter from sensor noise. Battery: the hook only
 * subscribes while the drive screen is visible, and only
 * re-renders on >=2° change.
 */

import {
  distanceMeters,
  FINAL_APPROACH_METERS,
  partnerFreshness,
} from './partnerRoute';

export { FINAL_APPROACH_METERS };

export interface CompassSample {
  /** True heading (declination-corrected) when the OS knows it. */
  trueHeading: number;
  /** Magnetic heading; always present on Android. */
  magHeading: number;
  /** Calibration LEVEL, not degrees: 3 high, 2 medium, 1 low, 0 none. */
  accuracy: number;
}

export type HeadingSource = 'compass' | 'gps-course' | 'none';

export interface ResolvedHeading {
  headingDeg: number | null;
  source: HeadingSource;
  /** Compass needs the figure-8 calibration wave. */
  needsCalibration: boolean;
}

/** At/above this speed GPS course is trustworthy and preferred. */
export const GPS_COURSE_MIN_SPEED_MPS = 3;
/** Below this level the reading is interference, not facing. */
export const COMPASS_MIN_LEVEL = 1;
/** Below this level: show it, but ask for calibration. */
export const COMPASS_GOOD_LEVEL = 2;
/** Time between arrow updates while it is still turning. */
export const HEADING_STEP_MS = 60;
const HEADING_DEADBAND_DEG = 1.5;

export function normalizeDeg(deg: number): number {
  return ((deg % 360) + 360) % 360;
}

/** Signed smallest turn from a to b, in (-180, 180]. */
export function angleDeltaDeg(from: number, to: number): number {
  const d = normalizeDeg(to - from);
  return d > 180 ? d - 360 : d;
}

/**
 * One smoothing step on the circle. alpha scales with turn size:
 * small wiggles are mostly noise (heavy smoothing), a real turn
 * is followed quickly so the arrow never lags behind the hand.
 */
export function smoothHeadingDeg(
  prev: number | null,
  next: number,
  deadbandDeg = HEADING_DEADBAND_DEG
): number {
  const target = normalizeDeg(next);
  if (prev == null || !isFinite(prev)) return target;
  const delta = angleDeltaDeg(prev, target);
  if (Math.abs(delta) <= deadbandDeg) return normalizeDeg(prev);
  const alpha = Math.abs(delta) > 45 ? 0.65 : Math.abs(delta) > 12 ? 0.45 : 0.3;
  return normalizeDeg(prev + delta * alpha);
}

export interface HeadingFollower {
  /** Newest compass heading; null = compass unusable, stop. */
  push: (headingDeg: number | null) => void;
  current: () => number | null;
  stop: () => void;
}

/**
 * Follows the compass until the turn is finished. Android only sends
 * a sample when the phone has turned another ~2°, so smoothing once
 * per sample left the arrow 10-20° short after every quick turn,
 * for as long as the phone was then held still.
 */
export function createHeadingFollower(
  onStep: (headingDeg: number) => void,
  clock: {
    now: () => number;
    set: (fn: () => void, ms: number) => unknown;
    clear: (timer: unknown) => void;
  } = {
    now: () => Date.now(),
    set: (fn, ms) => setTimeout(fn, ms),
    clear: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  }
): HeadingFollower {
  let target: number | null = null;
  let smoothed: number | null = null;
  let timer: unknown = null;
  let lastStepAt = -Infinity;

  const stopTimer = () => {
    if (timer !== null) clock.clear(timer);
    timer = null;
  };
  const step = () => {
    timer = null;
    if (target === null) return;
    lastStepAt = clock.now();
    smoothed = smoothHeadingDeg(smoothed, target);
    if (Math.abs(angleDeltaDeg(smoothed, target)) > HEADING_DEADBAND_DEG) {
      timer = clock.set(step, HEADING_STEP_MS);
    }
    onStep(smoothed);
  };
  const stop = () => {
    stopTimer();
    target = null;
    smoothed = null;
  };
  return {
    push(headingDeg) {
      if (headingDeg === null) {
        stop();
        return;
      }
      target = headingDeg;
      if (timer !== null) return;
      const wait = HEADING_STEP_MS - (clock.now() - lastStepAt);
      // A clock set back must not hold the arrow still.
      if (wait > 0 && wait <= HEADING_STEP_MS) timer = clock.set(step, wait);
      else step();
    },
    current: () => smoothed,
    stop,
  };
}

/** Compass heading from a raw sample, or null when unusable. */
export function compassHeadingDeg(sample: CompassSample | null): {
  headingDeg: number | null;
  needsCalibration: boolean;
} {
  if (!sample) return { headingDeg: null, needsCalibration: false };
  // Exactly -1 = not known yet. Other small negatives are real: just
  // west of north, once the local declination has been added.
  const hasTrue =
    typeof sample.trueHeading === 'number' &&
    isFinite(sample.trueHeading) &&
    sample.trueHeading !== -1;
  const raw = hasTrue ? sample.trueHeading : sample.magHeading;
  if (typeof raw !== 'number' || !isFinite(raw) || raw === -1) {
    return { headingDeg: null, needsCalibration: true };
  }
  const level = sample.accuracy;
  if (typeof level === 'number' && level < COMPASS_MIN_LEVEL) {
    // Magnetic interference (car body, magnets, indoors steel):
    // a wrong arrow is worse than no arrow.
    return { headingDeg: null, needsCalibration: true };
  }
  return {
    headingDeg: normalizeDeg(raw),
    needsCalibration:
      typeof level === 'number' && level < COMPASS_GOOD_LEVEL,
  };
}

export function resolveHeading(args: {
  compass: CompassSample | null;
  /** Smoothed compass heading (hook owns smoothing). */
  smoothedCompassDeg: number | null;
  gpsCourseDeg: number | null | undefined;
  speedMps: number | null | undefined;
}): ResolvedHeading {
  const { needsCalibration } = compassHeadingDeg(args.compass);
  const speed = typeof args.speedMps === 'number' ? args.speedMps : null;
  const course =
    typeof args.gpsCourseDeg === 'number' &&
    isFinite(args.gpsCourseDeg) &&
    args.gpsCourseDeg >= 0
      ? normalizeDeg(args.gpsCourseDeg)
      : null;
  const compass =
    args.smoothedCompassDeg != null && isFinite(args.smoothedCompassDeg)
      ? normalizeDeg(args.smoothedCompassDeg)
      : null;

  if (speed != null && speed >= GPS_COURSE_MIN_SPEED_MPS && course != null) {
    return { headingDeg: course, source: 'gps-course', needsCalibration };
  }
  if (compass != null) {
    return { headingDeg: compass, source: 'compass', needsCalibration };
  }
  if (course != null && speed != null && speed > 0.8) {
    return { headingDeg: course, source: 'gps-course', needsCalibration };
  }
  return { headingDeg: null, source: 'none', needsCalibration };
}

/** Initial bearing from me to a target, degrees clockwise from north. */
export function bearingToDeg(
  from: { latitude: number; longitude: number },
  to: { latitude: number; longitude: number }
): number {
  const rad = Math.PI / 180;
  const dLng = (to.longitude - from.longitude) * rad;
  const lat1 = from.latitude * rad;
  const lat2 = to.latitude * rad;
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return normalizeDeg(Math.atan2(y, x) / rad);
}

/**
 * Where the target sits relative to where I face:
 * 0 = straight ahead, +90 = to my right, ±180 = behind me.
 * This is the meet arrow's rotation.
 */
export function relativeBearingDeg(
  myHeadingDeg: number,
  targetBearingDeg: number
): number {
  return angleDeltaDeg(myHeadingDeg, targetBearingDeg);
}

export function directionWord(relativeDeg: number): string {
  const a = Math.abs(relativeDeg);
  if (a <= 22.5) return 'straight ahead';
  if (a >= 157.5) return 'behind you';
  const side = relativeDeg > 0 ? 'right' : 'left';
  if (a <= 67.5) return `ahead-${side}`;
  if (a <= 112.5) return `to your ${side}`;
  return `behind-${side}`;
}

// ── Drawing an arrow ────────────────────────────────────────────

/** The 'navigate' icon's tip is drawn this far clockwise from up. */
const NAVIGATE_ICON_TILT_DEG = 45;

/** Rotation that makes the 'navigate' icon point `deg` from up. */
export function navigateIconRotationDeg(deg: number): number {
  return normalizeDeg(deg - NAVIGATE_ICON_TILT_DEG);
}

/** Map markers stay upright on screen while the map turns under them. */
export function screenRotationDeg(
  headingDeg: number,
  mapBearingDeg: number
): number {
  return normalizeDeg(headingDeg - mapBearingDeg);
}

// ── Final approach: exact partner, local arrow (2026-12-29) ────────
// Inside 300 m the road route can only aim at the
// rounded grid cell; the last metres belong to the exact in-drive
// fix (already consented/shared inside the drive) shown as a
// bearing arrow relative to where the phone faces. Nothing here
// is sent anywhere: pure local geometry.

export interface FinalApproach {
  active: boolean;
  distanceMeters: number | null;
  /** Absolute bearing me → partner (exact fix). */
  bearingDeg: number | null;
  /** Arrow rotation vs my facing; null when heading unknown. */
  relativeDeg: number | null;
  direction: string | null;
  /** GPS accuracy too coarse to trust final metres blindly. */
  weakGps: boolean;
  /** Closer than the GPS error: any direction would be made up. */
  withinError: boolean;
  /** Age of the partner's position; no arrow once 'paused' (60 s). */
  freshness: 'live' | 'stale' | 'paused';
}

export function finalApproach(args: {
  me: { latitude: number; longitude: number } | null;
  partnerExact: { latitude: number; longitude: number } | null;
  myHeadingDeg: number | null;
  myAccuracyMeters?: number | null;
  partnerAccuracyMeters?: number | null;
  /** How long ago the partner's position was taken. */
  partnerFixAgeMs?: number;
}): FinalApproach {
  const inactive: FinalApproach = {
    active: false,
    distanceMeters: null,
    bearingDeg: null,
    relativeDeg: null,
    direction: null,
    weakGps: false,
    withinError: false,
    freshness: 'live',
  };
  if (!args.me || !args.partnerExact) return inactive;
  const freshness = partnerFreshness(0, args.partnerFixAgeMs ?? 0);
  if (freshness === 'offline' || freshness === 'none') return inactive;
  const distance = distanceMeters(args.me, args.partnerExact);
  if (distance > FINAL_APPROACH_METERS) {
    return { ...inactive, distanceMeters: distance };
  }
  const bearing = bearingToDeg(args.me, args.partnerExact);
  const worstAccuracy = Math.max(
    args.myAccuracyMeters ?? 0,
    args.partnerAccuracyMeters ?? 0
  );
  const withinError = worstAccuracy >= distance;
  const relative =
    args.myHeadingDeg != null &&
    isFinite(args.myHeadingDeg) &&
    !withinError &&
    freshness !== 'paused'
      ? relativeBearingDeg(args.myHeadingDeg, bearing)
      : null;
  return {
    active: true,
    distanceMeters: distance,
    bearingDeg: bearing,
    relativeDeg: relative,
    direction: relative != null ? directionWord(relative) : null,
    // Accuracy circle bigger than half the gap: arrow is a hint,
    // not a promise (indoor / urban canyon honesty).
    weakGps: worstAccuracy > Math.max(15, distance / 2),
    withinError,
    freshness,
  };
}
