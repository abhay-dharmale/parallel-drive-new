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

export interface RouteResult {
  distanceMeters: number;
  durationSeconds: number;
  geometry: RouteGeometry;
  fetchedAt: number;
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
    return {
      distanceMeters: 0,
      durationSeconds: 0,
      geometry: {
        type: 'LineString',
        coordinates: [
          [origin.longitude, origin.latitude],
          [destination.longitude, destination.latitude],
        ],
      },
      fetchedAt: Date.now(),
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
    const url = `${ROUTING_BASE_URL}/route/v1/driving/${origin.longitude},${origin.latitude};${destination.longitude},${destination.latitude}?overview=full&geometries=geojson&steps=false`;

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

    const primaryRoute = data.routes[0];
    const result: RouteResult = {
      distanceMeters: primaryRoute.distance ?? 0,
      durationSeconds: primaryRoute.duration ?? 0,
      geometry: primaryRoute.geometry ?? {
        type: 'LineString',
        coordinates: [
          [origin.longitude, origin.latitude],
          [destination.longitude, destination.latitude],
        ],
      },
      fetchedAt: Date.now(),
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
