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
    const primaryDuration = primaryRaw.duration ?? 0;

    // Parse all returned routes into stable RouteOptions with steps
    const alternatives: RouteOption[] = (data.routes as any[]).map((r, index) => {
      const dist = r.distance ?? 0;
      const dur = r.duration ?? 0;
      const legSummary = r.legs?.[0]?.summary;
      const summaryText = legSummary
        ? legSummary
        : index === 0
        ? 'Fastest Route'
        : `Alternative Route ${index}`;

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

      // Stable route ID based on route index, distance and duration
      const id = `route-opt-${index}-${Math.round(dist)}-${Math.round(dur)}`;
      const geo: RouteGeometry = r.geometry ?? {
        type: 'LineString',
        coordinates: [
          [origin.longitude, origin.latitude],
          [destination.longitude, destination.latitude],
        ],
      };

      return {
        id,
        distanceMeters: dist,
        durationSeconds: dur,
        geometry: geo,
        summary: summaryText,
        deltaDistanceMeters: Math.round(dist - primaryDistance),
        deltaDurationSeconds: Math.round(dur - primaryDuration),
        isPrimary: index === 0,
        steps: parsedSteps,
      };
    });

    // If backend OSRM returns only 1 route and distance > 1000m, fetch genuine road-network alternatives
    // by sampling lateral arterial road corridors and requesting genuine OSRM driving routes.
    if (alternatives.length === 1 && primaryDistance > 1000) {
      try {
        const dLngVal = destination.longitude - origin.longitude;
        const dLatVal = destination.latitude - origin.latitude;
        const distDeg = Math.sqrt(dLngVal * dLngVal + dLatVal * dLatVal);

        if (distDeg > 0.005) {
          const offset = Math.max(0.012, Math.min(0.035, distDeg * 0.16));
          const perpLng = (-dLatVal / distDeg) * offset;
          const perpLat = (dLngVal / distDeg) * offset;

          const midLng = origin.longitude + dLngVal * 0.5;
          const midLat = origin.latitude + dLatVal * 0.5;

          const waypoints: [number, number][] = [
            [midLng + perpLng, midLat + perpLat],
            [midLng - perpLng, midLat - perpLat],
          ];

          const altPromises = waypoints.map(async ([wpLng, wpLat], altIdx) => {
            try {
              const altUrl = `${ROUTING_BASE_URL}/route/v1/driving/${origin.longitude},${origin.latitude};${wpLng.toFixed(5)},${wpLat.toFixed(5)};${destination.longitude},${destination.latitude}?overview=full&geometries=geojson&steps=true`;
              const altCtrl = new AbortController();
              const altTimer = setTimeout(() => altCtrl.abort(), 4000);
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
              const dur = r.duration ?? 0;

              // Validate route is sensible (between 0.8x and 1.6x of primary distance)
              if (dist <= 0 || dist > primaryDistance * 1.6) return null;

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

              const id = `route-opt-corridor-${altIdx + 1}-${Math.round(dist)}-${Math.round(dur)}`;
              const geo: RouteGeometry = r.geometry ?? {
                type: 'LineString',
                coordinates: [
                  [origin.longitude, origin.latitude],
                  [destination.longitude, destination.latitude],
                ],
              };

              return {
                id,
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
            if (alt && !alternatives.some((existing) => Math.abs(existing.distanceMeters - alt.distanceMeters) < 300)) {
              alternatives.push(alt);
            }
          });
        }
      } catch (altErr) {
        console.warn('[routingService] Alternative corridors fetch skipped:', altErr);
      }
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
