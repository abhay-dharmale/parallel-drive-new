/**
 * proximitySmoothing.ts
 *
 * Accuracy-aware position smoothing for PROXIMITY ONLY.
 *
 * Why: two phones sitting on the same table still report GPS fixes that
 * wander tens of metres inside their accuracy radius, so a distance
 * computed from raw fixes swings 60m → 10m → 45m while nobody moves.
 * The map markers and navigation keep the raw fixes (they want the
 * freshest truth); only the distance/bearing the UI quotes is computed
 * from smoothed positions, so "how far is my partner" reads as stable.
 *
 * Method per source ('me' | 'partner'):
 *  - each fix is weighted by 1 / accuracy² (accuracy floored at 5m, so
 *    one suspiciously perfect fix can't dominate forever), folded into
 *    a decaying weighted running point;
 *  - a fix whose accuracy is worse than 65m is rejected outright while
 *    a good fix (≤30m) arrived within the last 10s — a stale coarse
 *    cell fix must not drag the point away from a fresh GPS fix;
 *  - the reported position is a light EMA (alpha 0.35) toward that
 *    weighted point, which damps stationary wander instead of
 *    teleporting between raw fixes.
 */

export interface PositionFix {
  latitude: number;
  longitude: number;
  /** GPS accuracy radius in metres; null/undefined = unknown. */
  accuracy?: number | null;
  /** Fix time (ms epoch). Defaults to now when omitted. */
  timestamp?: number;
}

export interface SmoothedPosition {
  latitude: number;
  longitude: number;
}

export interface PositionSmoother {
  /** Fold a fix in; returns the current smoothed position (unchanged when the fix is rejected). */
  push: (fix: PositionFix) => SmoothedPosition | null;
  /** Forget everything (new drive / new partner). */
  reset: () => void;
  /** Current smoothed position without pushing a fix. */
  current: () => SmoothedPosition | null;
}

const ACCURACY_FLOOR_METERS = 5;
const DEFAULT_ACCURACY_METERS = 20;
const REJECT_ACCURACY_METERS = 65;
const GOOD_ACCURACY_METERS = 30;
const GOOD_FIX_WINDOW_MS = 10_000;
const WEIGHT_DECAY = 0.7;
const EMA_ALPHA = 0.35;

export function createPositionSmoother(): PositionSmoother {
  let weightedLat = 0;
  let weightedLng = 0;
  let totalWeight = 0;
  let smoothed: SmoothedPosition | null = null;
  // Timestamps of recent good fixes, for the coarse-fix rejection rule.
  let goodFixTimes: number[] = [];

  const effectiveAccuracy = (fix: PositionFix): number => {
    const raw =
      typeof fix.accuracy === 'number' && isFinite(fix.accuracy) && fix.accuracy > 0
        ? fix.accuracy
        : DEFAULT_ACCURACY_METERS;
    return Math.max(raw, ACCURACY_FLOOR_METERS);
  };

  return {
    push(fix: PositionFix): SmoothedPosition | null {
      if (
        !fix ||
        typeof fix.latitude !== 'number' ||
        typeof fix.longitude !== 'number' ||
        !isFinite(fix.latitude) ||
        !isFinite(fix.longitude)
      ) {
        return smoothed;
      }
      const now = typeof fix.timestamp === 'number' ? fix.timestamp : Date.now();
      const accuracy = effectiveAccuracy(fix);

      goodFixTimes = goodFixTimes.filter((t) => now - t <= GOOD_FIX_WINDOW_MS);
      if (accuracy <= GOOD_ACCURACY_METERS) {
        goodFixTimes.push(now);
      } else if (accuracy > REJECT_ACCURACY_METERS && goodFixTimes.length > 0 && smoothed) {
        // Coarse fix while a good one is still fresh: keep the point
        // the good fixes earned instead of letting it wander off.
        return smoothed;
      }

      const weight = 1 / (accuracy * accuracy);
      // Decay the accumulated weight so recent fixes steer the point;
      // without decay the running average would freeze after a minute.
      weightedLat *= WEIGHT_DECAY;
      weightedLng *= WEIGHT_DECAY;
      totalWeight *= WEIGHT_DECAY;
      weightedLat += fix.latitude * weight;
      weightedLng += fix.longitude * weight;
      totalWeight += weight;

      const targetLat = weightedLat / totalWeight;
      const targetLng = weightedLng / totalWeight;

      smoothed = smoothed
        ? {
            latitude: smoothed.latitude + EMA_ALPHA * (targetLat - smoothed.latitude),
            longitude: smoothed.longitude + EMA_ALPHA * (targetLng - smoothed.longitude),
          }
        : { latitude: targetLat, longitude: targetLng };
      return smoothed;
    },

    reset() {
      weightedLat = 0;
      weightedLng = 0;
      totalWeight = 0;
      smoothed = null;
      goodFixTimes = [];
    },

    current() {
      return smoothed;
    },
  };
}

/**
 * Round a distance to the display bucket used by the partner distance
 * text. Bucketing IS the anti-flicker: the rendered value can only
 * change when the distance genuinely crosses a bucket edge, so 47m
 * and 53m both read "50 m" instead of the digits churning per fix.
 */
export function bucketDistanceMeters(meters: number): number {
  if (meters < 100) return Math.round(meters / 5) * 5;
  if (meters < 1000) return Math.round(meters / 10) * 10;
  return meters;
}

/**
 * Format the partner distance for display:
 *  - < 25m    → "Together · <25 m" (GPS can't honestly split two
 *               phones in the same place finer than this)
 *  - 25–100m  → nearest 5m
 *  - 100m–1km → nearest 10m
 *  - ≥ 1km    → 1 decimal km
 */
export function formatDistanceDisplay(meters: number | null | undefined): string {
  if (meters === null || meters === undefined || isNaN(meters)) {
    return '—';
  }
  if (meters < 25) {
    return 'Together · <25 m';
  }
  if (meters < 1000) {
    return `${bucketDistanceMeters(meters)} m`;
  }
  return `${(meters / 1000).toFixed(1)} km`;
}
