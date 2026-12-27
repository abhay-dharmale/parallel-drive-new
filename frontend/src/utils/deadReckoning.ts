/**
 * deadReckoning.ts — partner-puck extrapolation between fixes
 * (PR #42, research item 1). Pure math, no platform imports.
 *
 * On a weak link partner fixes arrive 3–10s apart; rendering the
 * puck only at fix positions makes it teleport. Dead reckoning
 * projects the last fix forward along its speed/heading so the
 * puck glides, then eases onto the next real fix. Honesty rules:
 *  - Extrapolation caps at MAX_EXTRAPOLATE_MS (10s); past that the
 *    puck holds at the capped point and the existing >15s staleness
 *    UI (dimmed puck + "last seen") takes over — we never invent
 *    motion beyond the cap.
 *  - Speed decays over the extrapolation window (the partner may
 *    have braked/turned); distance travelled is the integral of a
 *    linearly decaying speed, so overshoot past a turn/stop is
 *    bounded well below naive speed×time.
 *  - No speed/heading on the fix (old build, persisted-row catch-up)
 *    → no extrapolation, puck sits on the fix exactly as before.
 *  - Display only: routing, proximity and meet logic keep using the
 *    real fix. This module must never feed decisions.
 */

export interface PartnerFix {
  latitude: number;
  longitude: number;
  /** m/s, null when the sender did not report it. */
  speedMps?: number | null;
  /** Degrees clockwise from north, null when unknown. */
  headingDeg?: number | null;
  /** Epoch ms the fix was taken (sender timestamp). */
  fixAtMs: number;
}

export const MAX_EXTRAPOLATE_MS = 10_000;
/** Below walking pace the puck is effectively parked; don't drift. */
export const MIN_EXTRAPOLATE_SPEED_MPS = 1.5;
/** Speed decays to this fraction by the cap (braking allowance). */
const SPEED_DECAY_FLOOR = 0.35;

const EARTH_RADIUS_M = 6_371_000;
const toRad = (deg: number) => (deg * Math.PI) / 180;
const toDeg = (rad: number) => (rad * 180) / Math.PI;

export interface DeadReckonOptions {
  /** Extrapolation cap; defaults to MAX_EXTRAPOLATE_MS (partner). */
  maxExtrapolateMs?: number;
  /**
   * Speed decays to this fraction by the cap. Partner default
   * (0.35) assumes braking over a 10s gap; the OWN puck extrapolates
   * at most ~2s between 1Hz navigation fixes, where near-constant
   * speed (0.85) is the honest model.
   */
  speedDecayFloor?: number;
}

/**
 * Projected display position for a fix at `nowMs`. Returns the fix
 * itself when extrapolation is not warranted.
 */
export function deadReckonedPosition(
  fix: PartnerFix,
  nowMs: number,
  options?: DeadReckonOptions
): { latitude: number; longitude: number; extrapolated: boolean } {
  const base = { latitude: fix.latitude, longitude: fix.longitude, extrapolated: false };
  if (
    !Number.isFinite(fix.latitude) ||
    !Number.isFinite(fix.longitude) ||
    !Number.isFinite(fix.fixAtMs)
  ) {
    return base;
  }
  const speed = fix.speedMps;
  const heading = fix.headingDeg;
  if (
    typeof speed !== 'number' ||
    !Number.isFinite(speed) ||
    speed < MIN_EXTRAPOLATE_SPEED_MPS ||
    typeof heading !== 'number' ||
    !Number.isFinite(heading)
  ) {
    return base;
  }
  const ageMs = nowMs - fix.fixAtMs;
  if (!Number.isFinite(ageMs) || ageMs <= 0) return base;

  const capMs =
    typeof options?.maxExtrapolateMs === 'number' &&
    Number.isFinite(options.maxExtrapolateMs) &&
    options.maxExtrapolateMs > 0
      ? options.maxExtrapolateMs
      : MAX_EXTRAPOLATE_MS;
  const decayFloor =
    typeof options?.speedDecayFloor === 'number' &&
    Number.isFinite(options.speedDecayFloor)
      ? Math.min(1, Math.max(0, options.speedDecayFloor))
      : SPEED_DECAY_FLOOR;
  const tSec = Math.min(ageMs, capMs) / 1000;
  const capSec = capMs / 1000;
  // Integral of speed decaying linearly from 1 → decayFloor
  // across the cap window: d = v·(t − (1−floor)·t²/(2·cap)).
  const distanceM =
    speed * (tSec - ((1 - decayFloor) * tSec * tSec) / (2 * capSec));
  if (distanceM <= 0) return base;

  const angular = distanceM / EARTH_RADIUS_M;
  const bearing = toRad(((heading % 360) + 360) % 360);
  const lat1 = toRad(fix.latitude);
  const lng1 = toRad(fix.longitude);
  const lat2 = Math.asin(
    Math.sin(lat1) * Math.cos(angular) +
      Math.cos(lat1) * Math.sin(angular) * Math.cos(bearing)
  );
  const lng2 =
    lng1 +
    Math.atan2(
      Math.sin(bearing) * Math.sin(angular) * Math.cos(lat1),
      Math.cos(angular) - Math.sin(lat1) * Math.sin(lat2)
    );
  return { latitude: toDeg(lat2), longitude: toDeg(lng2), extrapolated: true };
}

/**
 * Ease a displayed position toward a fresh fix instead of snapping:
 * exponential approach with a ~600ms time constant, snapping the
 * last metre. Returns the next display position for a frame
 * `dtMs` after the previous one.
 */
export function easeTowardFix(
  displayed: { latitude: number; longitude: number },
  target: { latitude: number; longitude: number },
  dtMs: number
): { latitude: number; longitude: number } {
  const dLat = target.latitude - displayed.latitude;
  const dLng = target.longitude - displayed.longitude;
  if (!Number.isFinite(dLat) || !Number.isFinite(dLng)) return target;
  // ~1m in degrees latitude; below that, snap.
  if (Math.abs(dLat) < 1e-5 && Math.abs(dLng) < 1e-5) return target;
  const safeDt = Number.isFinite(dtMs) ? Math.max(0, dtMs) : 0;
  const alpha = 1 - Math.exp(-safeDt / 600);
  return {
    latitude: displayed.latitude + dLat * alpha,
    longitude: displayed.longitude + dLng * alpha,
  };
}
