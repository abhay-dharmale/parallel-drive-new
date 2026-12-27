/**
 * navProgress.ts — arrival and off-route decisions for guidance
 * (pure, unit-tested).
 */

/** Fixes worse than this never decide arrival or a reroute. */
export const NAV_RELIABLE_ACCURACY_M = 40;
export const OFF_ROUTE_M = 50;
export const ARRIVAL_M = 45;
/** Beside the destination while the route still has a short tail. */
const ARRIVAL_TAIL_M = 250;

const reliable = (accuracyMeters: number | null | undefined): boolean =>
  accuracyMeters == null || accuracyMeters <= NAV_RELIABLE_ACCURACY_M;

/**
 * Arrived = at the end of the route while ON it, or right beside the
 * destination with the route nearly done. The remaining distance
 * alone is not enough (it is a projection: it reads 0 for a driver
 * far off to the side of the last segment), and neither is the
 * straight line (the far bank of a river is 40 m away).
 */
export function hasArrived(input: {
  remainingMeters: number;
  crossTrackMeters: number;
  straightLineMeters: number;
  accuracyMeters: number | null | undefined;
}): boolean {
  if (!reliable(input.accuracyMeters)) return false;
  if (input.remainingMeters <= ARRIVAL_M && input.crossTrackMeters <= OFF_ROUTE_M) return true;
  return input.straightLineMeters <= ARRIVAL_M && input.remainingMeters <= ARRIVAL_TAIL_M;
}

/** Consecutive reliable off-route samples; anything else resets. */
export function nextOffRouteSamples(
  previous: number,
  crossTrackMeters: number,
  accuracyMeters: number | null | undefined
): number {
  return crossTrackMeters > OFF_ROUTE_M && reliable(accuracyMeters) ? previous + 1 : 0;
}
