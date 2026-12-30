/**
 * previewRoute.ts — the "Where to?" route preview while the car moves.
 *
 * After joining, this phone's position updates every second or two. The
 * preview used to refetch on each one and fall back to the fastest
 * route, undoing the driver's pick.
 */
import { approxDistanceMeters } from '../services/networkResilience';

export interface PreviewPoint {
  latitude: number;
  longitude: number;
}

/** Moving less than this does not change which routes make sense. */
export const PREVIEW_REFETCH_METERS = 300;

/** The start point to route from: the held one until the car moved away. */
export function previewOrigin<T extends PreviewPoint>(held: T | null, now: T | null): T | null {
  if (!held || !now) return now;
  return approxDistanceMeters(held, now) > PREVIEW_REFETCH_METERS ? now : held;
}

/** The driver's pick while it still exists, else the fastest route. */
export function keepPickedRoute(
  pickedId: string | null,
  routes: ReadonlyArray<{ id: string; isPrimary?: boolean }> | undefined
): string | null {
  if (!routes || routes.length === 0) return null;
  if (pickedId && routes.some((r) => r.id === pickedId)) return pickedId;
  return (routes.find((r) => r.isPrimary) ?? routes[0]).id;
}
