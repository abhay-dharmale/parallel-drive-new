/**
 * routingService.ts
 *
 * Dedicated road-routing service using an OSRM-compatible routing engine.
 * Computes road distance, driving duration, and GeoJSON route line geometry.
 *
 * Features:
 * - Isolated request lifecycles per purpose (e.g. 'destination' vs 'partner')
 * - Destination requests never abort partner requests, and vice versa
 * - Configurable base URL (defaults to router.project-osrm.org, easily switched to self-hosted)
 * - In-memory LRU route cache
 * - Request cancellation via AbortController per purpose
 * - Optional caller-provided AbortSignal support
 * - Bounded network timeout (7s)
 * - Movement threshold checker (prevents recalculating when origin movement < 50m)
 * - Safe error recovery: never throws unhandled exceptions to UI
 */

export interface RouteGeometry {
  type: 'LineString';
  coordinates: [number, number][]; // [longitude, latitude]
}

export interface ManeuverInfo {
  type: string;
  modifier?: string;
  location: [number, number];
  instruction: string;
  icon: string;
}

export interface RouteStep {
  name: string;
  distanceMeters: number;
  durationSeconds: number;
  maneuver: ManeuverInfo;
}

export interface RouteOption {
  id: string;
  distanceMeters: number;
  durationSeconds: number;
  geometry: RouteGeometry;
  summary: string;
  title?: string;
  deltaDistanceMeters: number;
  deltaDurationSeconds: number;
  isPrimary: boolean;
  steps?: RouteStep[];
}

export interface RouteResult {
  distanceMeters: number;
  durationSeconds: number;
  geometry: RouteGeometry;
  fetchedAt: number;
  alternatives?: RouteOption[];
  selectedRouteId?: string;
  steps?: RouteStep[];
}

/**
 * Computes the minimum cross-track distance in meters from a GPS coordinate [lng, lat]
 * to a route polyline [[lng, lat], ...].
 * Uses equirectangular projection centered on local latitude for high accuracy and performance.
 */
export function distanceToRoutePolylineMeters(
  point: [number, number],
  polyline: [number, number][]
): number {
  if (!polyline || polyline.length === 0) return Infinity;
  if (polyline.length === 1) {
    const [pLng, pLat] = point;
    const [rLng, rLat] = polyline[0];
    const R = 6371000;
    const rad = Math.PI / 180;
    const dLat = (rLat - pLat) * rad;
    const dLng = (rLng - pLng) * rad * Math.cos(((pLat + rLat) / 2) * rad);
    return Math.sqrt(dLat * dLat + dLng * dLng) * R;
  }

  const [pLng, pLat] = point;
  const R = 6371000;
  const rad = Math.PI / 180;
  let minDistance = Infinity;

  for (let i = 0; i < polyline.length - 1; i++) {
    const [aLng, aLat] = polyline[i];
    const [bLng, bLat] = polyline[i + 1];

    const midLat = ((aLat + bLat) / 2) * rad;
    const cosLat = Math.cos(midLat);

    // Vector AB in meters
    const abX = (bLng - aLng) * rad * R * cosLat;
    const abY = (bLat - aLat) * rad * R;

    // Vector AP in meters
    const apX = (pLng - aLng) * rad * R * cosLat;
    const apY = (pLat - aLat) * rad * R;

    const abLenSq = abX * abX + abY * abY;
    let t = 0;
    if (abLenSq > 0) {
      t = (apX * abX + apY * abY) / abLenSq;
      t = Math.max(0, Math.min(1, t));
    }

    // Nearest point on segment
    const nearestX = t * abX;
    const nearestY = t * abY;

    const distX = apX - nearestX;
    const distY = apY - nearestY;
    const dist = Math.sqrt(distX * distX + distY * distY);

    if (dist < minDistance) {
      minDistance = dist;
    }
  }

  return minDistance;
}

/**
 * Adjusts idealized free-flow OSRM duration to reflect real-world urban/highway driving pace
 * (intersections, tolls, and realistic average speed bounds).
 */
function calibrateDrivingDurationSeconds(rawDurationSeconds: number, distanceMeters: number): number {
  if (distanceMeters <= 0 || rawDurationSeconds <= 0) return Math.max(0, Math.round(rawDurationSeconds));
  const isIntercity = distanceMeters >= 30000;
  const paceFactor = isIntercity ? 1.4 : 1.35;
  const maxRealisticSpeedMps = isIntercity ? 18.8 : 11.5; // ~68 km/h intercity avg, ~41 km/h urban avg
  const scaled = rawDurationSeconds * paceFactor;
  const speedBounded = distanceMeters / maxRealisticSpeedMps;
  return Math.round(Math.max(scaled, speedBounded));
}

/**
 * Checks whether an alternative route represents a genuine distinct corridor rather than
 * a tiny-spur U-turn / lollipop detour off the primary highway.
 */
function isGenuineDistinctAlternative(
  altCoords: [number, number][],
  altDistance: number,
  primaryCoords: [number, number][],
  primaryDistance: number
): boolean {
  if (!altCoords || altCoords.length < 2 || !primaryCoords || primaryCoords.length < 2) {
    return false;
  }
  if (altDistance <= 0 || primaryDistance <= 0) return false;
  if (altDistance > primaryDistance * 1.45 || altDistance < primaryDistance * 0.9) {
    return false;
  }

  // Sample interior points along alternative route to ensure it isn't a brief spike loop
  const sampleCount = Math.min(18, Math.max(6, altCoords.length - 2));
  let closeToPrimary = 0;
  let maxDeviation = 0;

  for (let i = 1; i <= sampleCount; i++) {
    const idx = Math.floor((i / (sampleCount + 1)) * (altCoords.length - 1));
    const pt = altCoords[idx];
    const d = distanceToRoutePolylineMeters(pt, primaryCoords);
    if (d < 350) closeToPrimary++;
    if (d > maxDeviation) maxDeviation = d;
  }

  const overlapRatio = closeToPrimary / sampleCount;
  // Reject routes that hug >80% of the primary corridor while adding >20% detour distance (classic U-turn spur)
  if (overlapRatio > 0.8 && altDistance > primaryDistance * 1.2) {
    return false;
  }
  // Must diverge meaningfully somewhere (at least 180m for local trips, 450m for long trips)
  const minRequiredDiv = primaryDistance > 25000 ? 450 : 180;
  if (maxDeviation < minRequiredDiv && Math.abs(altDistance - primaryDistance) < 400) {
    return false;
  }

  return true;
}

export function buildManeuverInstruction(
  type: string,
  modifier?: string,
  streetName?: string
): { instruction: string; icon: string } {
  const name = streetName && streetName.trim().length > 0 ? streetName : '';
  const roadSuffix = name ? ` onto ${name}` : '';

  switch (type) {
    case 'depart':
      return { instruction: name ? `Head out on ${name}` : 'Head out', icon: '⇡' };
    case 'arrive':
      return { instruction: 'You have arrived at your destination', icon: '🏁' };
    case 'turn':
    case 'end of road':
    case 'fork':
      if (modifier === 'left') return { instruction: `Turn left${roadSuffix}`, icon: '↰' };
      if (modifier === 'right') return { instruction: `Turn right${roadSuffix}`, icon: '↱' };
      if (modifier === 'slight left') return { instruction: `Keep left${roadSuffix}`, icon: '↖' };
      if (modifier === 'slight right') return { instruction: `Keep right${roadSuffix}`, icon: '↗' };
      if (modifier === 'sharp left') return { instruction: `Sharp left${roadSuffix}`, icon: '⮢' };
      if (modifier === 'sharp right') return { instruction: `Sharp right${roadSuffix}`, icon: '⮣' };
      if (modifier === 'u-turn') return { instruction: `Make a U-turn${roadSuffix}`, icon: '↵' };
      return { instruction: `Continue${roadSuffix}`, icon: '⇡' };
    case 'on ramp':
      return { instruction: `Take the ramp${roadSuffix}`, icon: '↗' };
    case 'off ramp':
      return { instruction: `Take the exit${roadSuffix}`, icon: '↘' };
    case 'merge':
      return { instruction: `Merge${roadSuffix}`, icon: '⇡' };
    case 'roundabout':
    case 'rotary':
      return { instruction: `Enter roundabout${roadSuffix}`, icon: '🔄' };
    case 'new name':
      return { instruction: name ? `Continue onto ${name}` : 'Continue straight', icon: '⇡' };
    default:
      return { instruction: name ? `Continue on ${name}` : 'Continue straight', icon: '⇡' };
  }
}

export interface Coordinate {
  latitude: number;
  longitude: number;
}

export type RoutePurpose = 'destination' | 'partner' | string;

export interface FetchRouteOptions {
  purpose?: RoutePurpose;
  signal?: AbortSignal;
}

const ROUTING_BASE_URL =
  process.env.EXPO_PUBLIC_ROUTING_URL || 'https://router.project-osrm.org';

const REQUEST_TIMEOUT_MS = 7000;
const MAX_CACHE_ENTRIES = 40;

// LRU in-memory cache keyed by 4-decimal rounded coordinates (~11m precision)
const routeCache = new Map<string, RouteResult>();

// Isolated in-flight requests and generations per route purpose
interface ActiveRequest {
  controller: AbortController;
  requestId: number;
}

const activeRequestsByPurpose = new Map<string, ActiveRequest>();
const requestCounterByPurpose = new Map<string, number>();

/**
 * Generates a stable cache key rounded to ~11m precision to maximize cache hits
 * while maintaining navigation fidelity.
 */
function makeCacheKey(start: Coordinate, dest: Coordinate): string {
  const sLng = start.longitude.toFixed(4);
  const sLat = start.latitude.toFixed(4);
  const dLng = dest.longitude.toFixed(4);
  const dLat = dest.latitude.toFixed(4);
  return `${sLng},${sLat};${dLng},${dLat}`;
}

/**
 * Quick Haversine distance in meters to evaluate movement thresholds.
 */
export function getDistanceMeters(a: Coordinate, b: Coordinate): number {
  const R = 6371000;
  const dLat = ((b.latitude - a.latitude) * Math.PI) / 180;
  const dLng = ((b.longitude - a.longitude) * Math.PI) / 180;
  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const sq =
    sinDLat * sinDLat +
    Math.cos((a.latitude * Math.PI) / 180) *
      Math.cos((b.latitude * Math.PI) / 180) *
      sinDLng *
      sinDLng;
  return 2 * R * Math.atan2(Math.sqrt(sq), Math.sqrt(1 - sq));
}

/**
 * Returns true if current coordinate has moved more than `thresholdMeters` (default 50m)
 * from the previous reference coordinate.
 */
export function hasMovedMaterially(
  prev: Coordinate | null | undefined,
  current: Coordinate | null | undefined,
  thresholdMeters = 50
): boolean {
  if (!prev || !current) return true;
  return getDistanceMeters(prev, current) >= thresholdMeters;
}

/**
 * Cancel ongoing route request(s).
 * If `purpose` is specified ('destination' | 'partner'), only cancels that specific purpose.
 * If omitted, cancels all active route requests.
 */
export function cancelPendingRouteRequest(purpose?: RoutePurpose): void {
  if (purpose) {
    const entry = activeRequestsByPurpose.get(purpose);
    if (entry) {
      entry.controller.abort();
      activeRequestsByPurpose.delete(purpose);
    }
  } else {
    for (const [, entry] of activeRequestsByPurpose.entries()) {
      entry.controller.abort();
    }
    activeRequestsByPurpose.clear();
  }
}

/**
 * Fetch a driving route between origin and destination coordinates.
 * Supports purpose-based concurrency ('destination' vs 'partner') so unrelated
 * requests do not abort one another.
 * Returns null if route could not be calculated or if request was aborted.
 */
export async function fetchDrivingRoute(
  origin: Coordinate,
  destination: Coordinate,
  options?: FetchRouteOptions | RoutePurpose
): Promise<RouteResult | null> {
  const purpose = typeof options === 'string' ? options : options?.purpose || 'default';
  const callerSignal = typeof options === 'object' ? options?.signal : undefined;

  // Validate coordinates
  if (
    !isFinite(origin.latitude) ||
    !isFinite(origin.longitude) ||
    !isFinite(destination.latitude) ||
    !isFinite(destination.longitude)
  ) {
    return null;
  }

  // Same coordinates guard (< 15 meters)
  if (getDistanceMeters(origin, destination) < 15) {
    const geo: RouteGeometry = {
      type: 'LineString',
      coordinates: [
        [origin.longitude, origin.latitude],
        [destination.longitude, destination.latitude],
      ],
    };
    const defaultOption: RouteOption = {
      id: 'route-opt-direct',
      distanceMeters: 0,
      durationSeconds: 0,
      geometry: geo,
      summary: 'Arrived / Direct',
      deltaDistanceMeters: 0,
      deltaDurationSeconds: 0,
      isPrimary: true,
    };
    return {
      distanceMeters: 0,
      durationSeconds: 0,
      geometry: geo,
      fetchedAt: Date.now(),
      alternatives: [defaultOption],
      selectedRouteId: defaultOption.id,
    };
  }

  const cacheKey = makeCacheKey(origin, destination);
  const cached = routeCache.get(cacheKey);
  // Re-use cached route if less than 60 seconds old
  if (cached && Date.now() - cached.fetchedAt < 60000) {
    return cached;
  }

  // Abort any prior in-flight request for THIS PURPOSE only (never cancels other purposes!)
  cancelPendingRouteRequest(purpose);

  const nextId = (requestCounterByPurpose.get(purpose) || 0) + 1;
  requestCounterByPurpose.set(purpose, nextId);
  const reqId = nextId;

  const controller = new AbortController();
  activeRequestsByPurpose.set(purpose, { controller, requestId: reqId });

  // Listen to caller's abort signal if supplied
  let callerAbortListener: (() => void) | null = null;
  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort();
    } else {
      callerAbortListener = () => controller.abort();
      callerSignal.addEventListener('abort', callerAbortListener, { once: true });
    }
  }

  const timeoutId = setTimeout(() => {
    controller.abort();
  }, REQUEST_TIMEOUT_MS);

  try {
    // Request up to 3 alternative routes and turn steps from OSRM engine
    const url = `${ROUTING_BASE_URL}/route/v1/driving/${origin.longitude},${origin.latitude};${destination.longitude},${destination.latitude}?overview=full&geometries=geojson&steps=true&alternatives=3`;

    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        'User-Agent': 'ParallelDrive/1.0',
      },
    });

    if (!response.ok) {
      return null;
    }

    const data = await response.json();

    // Verify request is still the newest for THIS PURPOSE
    const currentEntry = activeRequestsByPurpose.get(purpose);
    if (!currentEntry || currentEntry.requestId !== reqId) {
      return null;
    }

    if (data.code !== 'Ok' || !data.routes || data.routes.length === 0) {
      return null;
    }

    const primaryRaw = data.routes[0];
    const primaryDistance = primaryRaw.distance ?? 0;
    const rawPrimaryDuration = primaryRaw.duration ?? 0;
    const primaryDuration = calibrateDrivingDurationSeconds(rawPrimaryDuration, primaryDistance);
    const primaryGeoCoords: [number, number][] = primaryRaw.geometry?.coordinates || [];

    // Parse all returned routes into stable RouteOptions with steps
    const alternatives: RouteOption[] = [];

    (data.routes as any[]).forEach((r, index) => {
      const dist = r.distance ?? 0;
      const geo: RouteGeometry = r.geometry ?? {
        type: 'LineString',
        coordinates: [
          [origin.longitude, origin.latitude],
          [destination.longitude, destination.latitude],
        ],
      };

      if (index > 0) {
        if (!isGenuineDistinctAlternative(geo.coordinates, dist, primaryGeoCoords, primaryDistance)) {
          return;
        }
        if (alternatives.some((existing) => Math.abs(existing.distanceMeters - dist) < 350)) {
          return;
        }
      }

      const dur = calibrateDrivingDurationSeconds(r.duration ?? 0, dist);
      const legSummary = r.legs?.[0]?.summary;
      const summaryText = legSummary
        ? legSummary
        : index === 0
        ? 'Fastest Route'
        : `Alternative Route ${alternatives.length}`;

      const rawSteps: any[] = r.legs?.[0]?.steps || [];
      const parsedSteps: RouteStep[] = rawSteps.map((st) => {
        const stepName = st.name || '';
        const mType = st.maneuver?.type || 'turn';
        const mModifier = st.maneuver?.modifier;
        const mLoc = st.maneuver?.location || [origin.longitude, origin.latitude];
        const { instruction, icon } = buildManeuverInstruction(mType, mModifier, stepName);

        return {
          name: stepName,
          distanceMeters: Math.round(st.distance || 0),
          durationSeconds: Math.round(st.duration || 0),
          maneuver: {
            type: mType,
            modifier: mModifier,
            location: mLoc,
            instruction,
            icon,
          },
        };
      });

      alternatives.push({
        id: `route-opt-${alternatives.length}`,
        distanceMeters: dist,
        durationSeconds: dur,
        geometry: geo,
        summary: summaryText,
        deltaDistanceMeters: Math.round(dist - primaryDistance),
        deltaDurationSeconds: Math.round(dur - primaryDuration),
        isPrimary: alternatives.length === 0,
        steps: parsedSteps,
      });
    });

    // If fewer than 2 viable alternatives and trip > 1.2 km, sample genuine parallel arterial corridors
    if (alternatives.length < 2 && primaryDistance > 1200) {
      try {
        const midLatRad = ((origin.latitude + destination.latitude) / 2) * (Math.PI / 180);
        const cosLat = Math.max(0.2, Math.cos(midLatRad));
        const dLngMeters = (destination.longitude - origin.longitude) * 111320 * cosLat;
        const dLatMeters = (destination.latitude - origin.latitude) * 110540;
        const spanMeters = Math.sqrt(dLngMeters * dLngMeters + dLatMeters * dLatMeters);

        if (spanMeters > 500) {
          // Lateral corridor offset scaled in meters (500m..4500m), converted cleanly back to lng/lat
          const lateralMeters = Math.max(500, Math.min(4500, spanMeters * 0.1));
          const ux = -dLatMeters / spanMeters;
          const uy = dLngMeters / spanMeters;
          const dPerpLng = (ux * lateralMeters) / (111320 * cosLat);
          const dPerpLat = (uy * lateralMeters) / 110540;

          const midLng = (origin.longitude + destination.longitude) / 2;
          const midLat = (origin.latitude + destination.latitude) / 2;

          const waypoints: [number, number][] = [
            [midLng + dPerpLng, midLat + dPerpLat],
            [midLng - dPerpLng, midLat - dPerpLat],
          ];

          const radiusMeters = Math.max(1200, Math.min(5000, Math.round(lateralMeters * 1.1)));

          const altPromises = waypoints.map(async ([wpLng, wpLat], altIdx) => {
            try {
              const altUrl = `${ROUTING_BASE_URL}/route/v1/driving/${origin.longitude},${origin.latitude};${wpLng.toFixed(5)},${wpLat.toFixed(5)};${destination.longitude},${destination.latitude}?overview=full&geometries=geojson&steps=true&radiuses=1000;${radiusMeters};1000&continue_straight=true`;
              const altCtrl = new AbortController();
              const altTimer = setTimeout(() => altCtrl.abort(), 4500);
              const altRes = await fetch(altUrl, {
                signal: altCtrl.signal,
                headers: { Accept: 'application/json', 'User-Agent': 'ParallelDrive/1.0' },
              });
              clearTimeout(altTimer);
              if (!altRes.ok) return null;
              const altData = await altRes.json();
              if (altData.code !== 'Ok' || !altData.routes || altData.routes.length === 0) return null;
              const r = altData.routes[0];
              const dist = r.distance ?? 0;
              const geo: RouteGeometry = r.geometry ?? {
                type: 'LineString',
                coordinates: [
                  [origin.longitude, origin.latitude],
                  [destination.longitude, destination.latitude],
                ],
              };

              if (!isGenuineDistinctAlternative(geo.coordinates, dist, primaryGeoCoords, primaryDistance)) {
                return null;
              }

              const dur = calibrateDrivingDurationSeconds(r.duration ?? 0, dist);
              const legs = r.legs || [];
              const rawSteps: any[] = legs.flatMap((l: any) => l.steps || []);
              const parsedSteps: RouteStep[] = rawSteps.map((st: any) => {
                const stepName = st.name || '';
                const mType = st.maneuver?.type || 'turn';
                const mModifier = st.maneuver?.modifier;
                const mLoc = st.maneuver?.location || [origin.longitude, origin.latitude];
                const { instruction, icon } = buildManeuverInstruction(mType, mModifier, stepName);
                return {
                  name: stepName,
                  distanceMeters: Math.round(st.distance || 0),
                  durationSeconds: Math.round(st.duration || 0),
                  maneuver: { type: mType, modifier: mModifier, location: mLoc, instruction, icon },
                };
              });

              const summaryText = legs
                .map((l: any) => l.summary)
                .filter(Boolean)
                .join(' / ') || (altIdx === 0 ? 'Via Arterial Corridor' : 'Via Bypass Corridor');

              return {
                id: `route-opt-corridor-${altIdx + 1}`,
                distanceMeters: dist,
                durationSeconds: dur,
                geometry: geo,
                summary: summaryText,
                deltaDistanceMeters: Math.round(dist - primaryDistance),
                deltaDurationSeconds: Math.round(dur - primaryDuration),
                isPrimary: false,
                steps: parsedSteps,
              } as RouteOption;
            } catch {
              return null;
            }
          });

          const fetchedAlts = await Promise.all(altPromises);
          fetchedAlts.forEach((alt) => {
            if (alt && !alternatives.some((existing) => Math.abs(existing.distanceMeters - alt.distanceMeters) < 350)) {
              alternatives.push(alt);
            }
          });
        }
      } catch (altErr) {
        console.warn('[routingService] Alternative corridors fetch skipped:', altErr);
      }
    }

    // Sort non-primary alternatives by duration ascending and normalize IDs/deltas
    const firstOption = alternatives[0];
    if (alternatives.length > 1 && firstOption) {
      const rest = alternatives.slice(1).sort((a, b) => a.durationSeconds - b.durationSeconds);
      const sorted = [firstOption, ...rest].slice(0, 3);
      alternatives.splice(0, alternatives.length, ...sorted.map((opt, idx) => ({
        ...opt,
        id: `route-opt-${idx}`,
        isPrimary: idx === 0,
        deltaDistanceMeters: Math.round(opt.distanceMeters - firstOption.distanceMeters),
        deltaDurationSeconds: Math.round(opt.durationSeconds - firstOption.durationSeconds),
      })));
    }

    const primaryOption = alternatives[0];
    const result: RouteResult = {
      distanceMeters: primaryDistance,
      durationSeconds: primaryDuration,
      geometry: primaryOption?.geometry ?? {
        type: 'LineString',
        coordinates: [
          [origin.longitude, origin.latitude],
          [destination.longitude, destination.latitude],
        ],
      },
      fetchedAt: Date.now(),
      alternatives,
      selectedRouteId: primaryOption?.id,
      steps: primaryOption?.steps,
    };

    // Cache result
    if (routeCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = routeCache.keys().next().value;
      if (oldestKey) routeCache.delete(oldestKey);
    }
    routeCache.set(cacheKey, result);

    return result;
  } catch (err: unknown) {
    if ((err as Error)?.name === 'AbortError') {
      return null;
    }
    console.warn(`[routingService:${purpose}] route fetch failed:`, (err as Error)?.message);
    return null;
  } finally {
    clearTimeout(timeoutId);
    if (callerSignal && callerAbortListener) {
      try {
        callerSignal.removeEventListener('abort', callerAbortListener);
      } catch {}
    }
    const currentEntry = activeRequestsByPurpose.get(purpose);
    if (currentEntry?.controller === controller) {
      activeRequestsByPurpose.delete(purpose);
    }
  }
}
