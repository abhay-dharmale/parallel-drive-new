/**
 * routeSplit.ts — split a route polyline at a waypoint (PR #40).
 *
 * Via-partner journeys used to render the WHOLE route amber. The
 * user asked for only the leg to the partner in amber; the leg
 * after the partner (partner → destination) stays the default
 * route blue. Pure geometry, behaviourally tested.
 *
 * Coordinates are GeoJSON order [lng, lat]. The split point is the
 * projection of the waypoint onto the nearest polyline segment, so
 * the two legs share the exact split vertex — no gap, no overlap
 * flicker as the partner moves and the route refetches.
 */

export type LngLat = [number, number];

export interface RouteLegs {
  /** Origin → waypoint (amber). Always ≥2 points when non-null. */
  toWaypoint: LngLat[] | null;
  /** Waypoint → destination (default blue). Null when the waypoint
   *  is effectively the destination (navigate-to-partner). */
  afterWaypoint: LngLat[] | null;
}

function projectOnSegment(
  p: LngLat,
  a: LngLat,
  b: LngLat
): { point: LngLat; t: number; distSq: number } {
  const abx = b[0] - a[0];
  const aby = b[1] - a[1];
  const lenSq = abx * abx + aby * aby;
  const t =
    lenSq === 0
      ? 0
      : Math.max(0, Math.min(1, ((p[0] - a[0]) * abx + (p[1] - a[1]) * aby) / lenSq));
  const point: LngLat = [a[0] + abx * t, a[1] + aby * t];
  const dx = p[0] - point[0];
  const dy = p[1] - point[1];
  return { point, t, distSq: dx * dx + dy * dy };
}

/**
 * Split `coordinates` at the point nearest `waypoint`.
 * - Degenerate input (<2 points) → both legs null.
 * - Waypoint nearest the final vertex (within the last segment's
 *   end) → afterWaypoint null, whole route is the first leg.
 * - Waypoint nearest the start → first leg is just the opening
 *   segment portion; still ≥2 points so it renders.
 */
export function splitRouteAtWaypoint(
  coordinates: LngLat[] | null | undefined,
  waypoint: { latitude: number; longitude: number } | null | undefined
): RouteLegs {
  if (!coordinates || coordinates.length < 2 || !waypoint) {
    return { toWaypoint: null, afterWaypoint: null };
  }
  const target: LngLat = [waypoint.longitude, waypoint.latitude];

  let bestIndex = 0;
  let best: { point: LngLat; t: number; distSq: number } | null = null;
  for (let i = 0; i < coordinates.length - 1; i++) {
    const proj = projectOnSegment(target, coordinates[i], coordinates[i + 1]);
    if (!best || proj.distSq < best.distSq) {
      best = proj;
      bestIndex = i;
    }
  }
  if (!best) return { toWaypoint: null, afterWaypoint: null };

  const splitPoint = best.point;
  const toWaypoint: LngLat[] = [...coordinates.slice(0, bestIndex + 1), splitPoint];
  const afterWaypoint: LngLat[] = [splitPoint, ...coordinates.slice(bestIndex + 1)];

  // Waypoint at (or beyond) the destination end: no second leg.
  const atEnd = bestIndex === coordinates.length - 2 && best.t >= 0.999;
  // Dedupe consecutive identical vertices at the seam.
  const dedupe = (pts: LngLat[]): LngLat[] =>
    pts.filter(
      (pt, i) => i === 0 || pt[0] !== pts[i - 1][0] || pt[1] !== pts[i - 1][1]
    );

  const first = dedupe(toWaypoint);
  const second = atEnd ? null : dedupe(afterWaypoint);
  return {
    toWaypoint: first.length >= 2 ? first : null,
    afterWaypoint: second && second.length >= 2 ? second : null,
  };
}
