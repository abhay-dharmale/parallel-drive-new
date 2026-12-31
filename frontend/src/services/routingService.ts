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
  /** Via journeys: coordinate index of router leg boundary (seam). */
  legBoundaryIndex?: number | null;
}

export interface RouteResult {
  distanceMeters: number;
  durationSeconds: number;
  geometry: RouteGeometry;
  fetchedAt: number;
  alternatives?: RouteOption[];
  selectedRouteId?: string;
  steps?: RouteStep[];
  legBoundaryIndex?: number | null;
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
  // Google-style tolerance: a genuine alternative can be up to ~60% longer
  // (e.g. motorway vs through-town). The old 1.45x cap rejected many real alternatives.
  if (altDistance > primaryDistance * 1.6 || altDistance < primaryDistance * 0.85) {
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
  // Must diverge meaningfully somewhere (at least 120m for local trips, 300m for long trips)
  const minRequiredDiv = primaryDistance > 25000 ? 300 : 120;
  if (maxDeviation < minRequiredDiv && Math.abs(altDistance - primaryDistance) < 400) {
    return false;
  }

  return true;
}

function ordinal(n: number): string {
  const suffix = n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th';
  return `${n}${suffix}`;
}

export function buildManeuverInstruction(
  type: string,
  modifier?: string,
  streetName?: string,
  exit?: number
): { instruction: string; icon: string } {
  const name = streetName && streetName.trim().length > 0 ? streetName : '';
  const roadSuffix = name ? ` onto ${name}` : '';

  // OSRM writes 'uturn' and sends it on turn, continue and others.
  if (type !== 'arrive' && type !== 'depart' && (modifier === 'uturn' || modifier === 'u-turn')) {
    return { instruction: `Make a U-turn${roadSuffix}`, icon: '↵' };
  }
  const side = modifier?.includes('left') ? 'left' : modifier?.includes('right') ? 'right' : '';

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
      return { instruction: name ? `Continue${roadSuffix}` : 'Continue straight', icon: '⇡' };
    case 'on ramp':
      return { instruction: `Take the ramp${roadSuffix}`, icon: '↗' };
    case 'off ramp':
      return { instruction: `Take the exit${roadSuffix}`, icon: '↘' };
    case 'merge':
      return { instruction: `Merge${side ? ` ${side}` : ''}${roadSuffix}`, icon: '⇡' };
    case 'roundabout':
    case 'rotary':
      return {
        instruction: exit
          ? `At the roundabout, take the ${ordinal(exit)} exit${roadSuffix}`
          : `Enter roundabout${roadSuffix}`,
        icon: '🔄',
      };
    case 'exit roundabout':
    case 'exit rotary':
      return { instruction: `Leave the roundabout${roadSuffix}`, icon: '🔄' };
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

/**
 * Closed union (PR #33): the old `| string` made this `string`, so a
 * purpose typo silently created a new request-isolation lane instead
 * of a type error. Every caller purpose is listed here.
 */
export type RoutePurpose =
  | 'destination'
  | 'destination-preview'
  | 'partner'
  | 'meet'
  | 'reroute';

export interface FetchRouteOptions {
  purpose?: RoutePurpose;
  signal?: AbortSignal;
  /**
   * Optional intermediate stop: the route runs origin → via →
   * destination (used by "meet my partner", where the partner is an
   * added stop on the way to the shared destination). Both engines
   * thread it through (OSRM coordinate list, Valhalla locations
   * array); totals in the result cover the whole journey.
   */
  via?: Coordinate;
  /**
   * Which point in this request is the PARTNER's location (audit F2).
   * That point is rounded to 3 decimals (~110 m grid) before it
   * leaves the phone, and the request goes to ONE routing provider
   * (Valhalla primary, OSRM only on failure) instead of both in
   * parallel — the partner never consented to exact-coordinate
   * forwarding to public routing servers. 'origin' is the
   * partner-route view (destination is rounded too); 'via' is the
   * meet-route stop; 'destination' is meet with no shared
   * destination. Own coordinates stay exact.
   */
  partnerPoint?: 'origin' | 'via' | 'destination';
  /** The driver is waiting for this at speed: skip slow extra options. */
  quick?: boolean;
}

/** Snap a coordinate to the ~110 m partner-privacy grid (3 decimals). */
export function roundPartnerCoordinate(coord: Coordinate): Coordinate {
  return {
    latitude: Math.round(coord.latitude * 1000) / 1000,
    longitude: Math.round(coord.longitude * 1000) / 1000,
  };
}

const ROUTING_BASE_URL =
  process.env.EXPO_PUBLIC_ROUTING_URL || 'https://router.project-osrm.org';
const VALHALLA_URL =
  process.env.EXPO_PUBLIC_VALHALLA_URL || 'https://valhalla1.openstreetmap.de/route';

const REQUEST_TIMEOUT_MS = 8500;
/** Primary server silent this long: use the backup's answer if it has one. */
const SLOW_PRIMARY_MS = 3500;
/** Extra wait for the no-tolls option once the main route is known. */
const NO_TOLL_GRACE_MS = 2500;

/**
 * Decodes Valhalla precision-6 encoded polyline string into GeoJSON [lng, lat][] coordinates.
 */
function decodePolyline6(encoded: string): [number, number][] {
  const coords: [number, number][] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;

  while (index < encoded.length) {
    let shift = 0;
    let result = 0;
    let byte: number;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && index < encoded.length);
    const dLat = (result & 1) !== 0 ? ~(result >> 1) : result >> 1;
    lat += dLat;

    shift = 0;
    result = 0;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && index < encoded.length);
    const dLng = (result & 1) !== 0 ? ~(result >> 1) : result >> 1;
    lng += dLng;

    coords.push([lng / 1e6, lat / 1e6]);
  }
  return coords;
}

/** Valhalla's numeric maneuver types (its DirectionsLeg enum). */
const VALHALLA_MANEUVERS: Record<number, { type: string; modifier?: string }> = {
  1: { type: 'depart' },
  2: { type: 'depart' },
  3: { type: 'depart' },
  4: { type: 'arrive' },
  5: { type: 'arrive' },
  6: { type: 'arrive' },
  7: { type: 'new name' },
  8: { type: 'new name' },
  9: { type: 'turn', modifier: 'slight right' },
  10: { type: 'turn', modifier: 'right' },
  11: { type: 'turn', modifier: 'sharp right' },
  12: { type: 'turn', modifier: 'u-turn' },
  13: { type: 'turn', modifier: 'u-turn' },
  14: { type: 'turn', modifier: 'sharp left' },
  15: { type: 'turn', modifier: 'left' },
  16: { type: 'turn', modifier: 'slight left' },
  17: { type: 'on ramp' },
  18: { type: 'on ramp', modifier: 'slight right' },
  19: { type: 'on ramp', modifier: 'slight left' },
  20: { type: 'off ramp', modifier: 'slight right' },
  21: { type: 'off ramp', modifier: 'slight left' },
  22: { type: 'fork', modifier: 'straight' },
  23: { type: 'fork', modifier: 'slight right' },
  24: { type: 'fork', modifier: 'slight left' },
  25: { type: 'merge' },
  26: { type: 'roundabout' },
  27: { type: 'exit roundabout' },
  37: { type: 'merge', modifier: 'slight right' },
  38: { type: 'merge', modifier: 'slight left' },
};

function inferManeuverFromValhalla(instruction: string, valhallaType?: number): { type: string; modifier?: string } {
  // The number first: the sentence contains street names, and
  // "Continue on Brighton Road" is not a right turn.
  const known = valhallaType === undefined ? undefined : VALHALLA_MANEUVERS[valhallaType];
  if (known) return known;
  if (valhallaType !== undefined) return { type: 'new name' };
  const lower = (instruction || '').toLowerCase();
  if (lower.includes('destination') || lower.includes('arrive')) return { type: 'arrive' };
  if (lower.includes('roundabout')) return { type: 'roundabout' };
  if (lower.includes('u-turn')) return { type: 'turn', modifier: 'u-turn' };
  if (lower.includes('sharp left')) return { type: 'turn', modifier: 'sharp left' };
  if (lower.includes('sharp right')) return { type: 'turn', modifier: 'sharp right' };
  if (lower.includes('bear left') || lower.includes('slight left') || lower.includes('keep left')) {
    return { type: 'turn', modifier: 'slight left' };
  }
  if (lower.includes('bear right') || lower.includes('slight right') || lower.includes('keep right')) {
    return { type: 'turn', modifier: 'slight right' };
  }
  if (lower.includes('left')) return { type: 'turn', modifier: 'left' };
  if (lower.includes('right')) return { type: 'turn', modifier: 'right' };
  return { type: 'new name' };
}

function parseValhallaTrip(
  trip: any,
  origin: Coordinate,
  destination: Coordinate,
  title: string,
  isPrimary: boolean
): RouteOption | null {
  // A via journey comes back as MULTIPLE legs (one per hop). Join
  // their shapes into one polyline and concatenate the maneuvers with
  // their shape indices re-based onto the joined line; trip.summary
  // already totals the whole journey.
  const legs: any[] = Array.isArray(trip?.legs) ? trip.legs : [];
  if (legs.length === 0 || !legs[0]?.shape) return null;

  const coords: [number, number][] = [];
  const rawManeuvers: any[] = [];
  let legBoundaryIndex: number | null = null;
  for (const leg of legs) {
    if (!leg?.shape) return null;
    const legCoords = decodePolyline6(leg.shape);
    if (legCoords.length < 2) return null;
    // Leg-local shape index 0 of legs 2..n is the previous leg's last
    // point (the via stop itself): it maps onto the joined line's
    // current last index, and its duplicate coordinate is not
    // appended again (no zero-length segment at the stop).
    const base = coords.length === 0 ? 0 : coords.length - 1;
    for (const m of (leg.maneuvers || []) as any[]) {
      rawManeuvers.push({ ...m, begin_shape_index: base + (m.begin_shape_index ?? 0) });
    }
    coords.push(...(coords.length === 0 ? legCoords : legCoords.slice(1)));
    if (legBoundaryIndex === null && legs.length > 1) legBoundaryIndex = coords.length - 1;
  }
  if (coords.length < 2) return null;

  const totalLengthKm =
    trip.summary?.length ??
    legs.reduce((sum: number, l: any) => sum + (l.summary?.length ?? 0), 0);
  const totalTimeSec =
    trip.summary?.time ?? legs.reduce((sum: number, l: any) => sum + (l.summary?.time ?? 0), 0);
  const distanceMeters = Math.round(totalLengthKm * 1000);
  const rawDurationSeconds = Math.round(totalTimeSec);
  if (distanceMeters <= 0 || rawDurationSeconds <= 0) return null;
  // Apply the SAME real-world duration calibration used for OSRM routes.
  // Previously Valhalla durations were used raw while OSRM durations were inflated
  // ~1.35-1.4x, so the ETA for the same road jumped whenever the answering engine flipped.
  const durationSeconds = calibrateDrivingDurationSeconds(rawDurationSeconds, distanceMeters);
  const durationScale = rawDurationSeconds > 0 ? durationSeconds / rawDurationSeconds : 1;

  const steps: RouteStep[] = rawManeuvers.map((m) => {
    const instr = (m.instruction || 'Proceed along route').replace(/\.$/, '');
    const street = Array.isArray(m.street_names) && m.street_names.length > 0 ? m.street_names[0] : '';
    const { type, modifier } = inferManeuverFromValhalla(instr, m.type);
    const shapeIdx = Math.min(coords.length - 1, Math.max(0, m.begin_shape_index ?? 0));
    const mLoc = coords[shapeIdx] || [origin.longitude, origin.latitude];
    return {
      name: street,
      distanceMeters: Math.round((m.length || 0) * 1000),
      durationSeconds: Math.round((m.time || 0) * durationScale),
      maneuver: {
        type,
        modifier,
        location: mLoc,
        instruction: instr,
        icon: '⇡',
      },
    };
  });

  const roadNames = rawManeuvers
    .flatMap((m) => (Array.isArray(m.street_names) ? m.street_names : []))
    .filter(Boolean);
  const summary = roadNames[0] ? `Via ${roadNames[0]}` : title;

  return {
    id: isPrimary ? 'route-opt-0' : `route-opt-${title.toLowerCase().replace(/\s+/g, '-')}`,
    distanceMeters,
    durationSeconds,
    geometry: {
      type: 'LineString',
      coordinates: coords.length > 0 ? coords : [[origin.longitude, origin.latitude], [destination.longitude, destination.latitude]],
    },
    summary,
    title,
    deltaDistanceMeters: 0,
    deltaDurationSeconds: 0,
    isPrimary,
    steps,
    legBoundaryIndex,
  };
}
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
function makeCacheKey(
  start: Coordinate,
  dest: Coordinate,
  via?: Coordinate,
  purpose?: string,
  partnerPoint?: string
): string {
  const sLng = start.longitude.toFixed(4);
  const sLat = start.latitude.toFixed(4);
  const dLng = dest.longitude.toFixed(4);
  const dLat = dest.latitude.toFixed(4);
  // A via route is a different journey from the direct one — it must
  // never be served the direct route's cache entry.
  const viaPart = via ? `${via.longitude.toFixed(4)},${via.latitude.toFixed(4)};` : '';
  // Purpose + partnerPoint are part of the identity (PR #33): a meet
  // result must never serve a destination request with coincidentally
  // equal rounded coordinates — alternatives/steps semantics differ.
  return `${purpose ?? ''}|${partnerPoint ?? ''}|${sLng},${sLat};${viaPart}${dLng},${dLat}`;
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
 * Stable identity for a route corridor, derived from its geometry + length.
 * Rank-based ids (route-opt-0/1/2) change whenever a refetch re-ranks routes, which made a
 * saved selection (or a partner's route proposal) silently point at a different corridor.
 * A fingerprint id stays attached to the same physical corridor across refetches.
 */
export function routeFingerprint(coords: [number, number][], distanceMeters: number): string {
  if (!coords || coords.length === 0) return `route-${Math.round(distanceMeters)}`;
  const samples: [number, number][] = [
    coords[0],
    coords[Math.floor(coords.length / 4)],
    coords[Math.floor(coords.length / 2)],
    coords[Math.floor((3 * coords.length) / 4)],
    coords[coords.length - 1],
  ];
  let hash = 5381;
  const str = samples.map(([lng, lat]) => `${lng.toFixed(4)},${lat.toFixed(4)}`).join(';') + `|${Math.round(distanceMeters / 50)}`;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) + hash + str.charCodeAt(i)) | 0;
  }
  return `route-${(hash >>> 0).toString(36)}`;
}

// ─── Preferred route (chosen on the destination screen, applied on the drive screen) ──
let preferredRouteId: string | null = null;
export function setPreferredRouteId(id: string | null): void {
  preferredRouteId = id;
}
export function consumePreferredRouteId(): string | null {
  const id = preferredRouteId;
  preferredRouteId = null;
  return id;
}

// ─── Live route progress (turn-by-turn) ──────────────────────────────────────

export interface RouteProgress {
  /** Distance from the user to the nearest point on the route polyline. >~50m sustained = off route. */
  crossTrackMeters: number;
  /** Distance still to travel along the route, in meters. */
  remainingDistanceMeters: number;
  /** Estimated seconds remaining, scaled from the route's own duration by remaining fraction. */
  remainingDurationSeconds: number;
  /** Index into `steps` of the next maneuver the user has not yet reached. */
  currentStepIndex: number;
  /** Along-route distance to that next maneuver, in meters (not straight-line). */
  distanceToNextManeuverMeters: number | null;
  /** Position along the geometry; feed back as previousAlongMeters. */
  alongMeters: number;
}

/**
 * Projects a GPS position onto a route polyline and derives live navigation progress:
 * remaining distance/duration, which step is next, and how far along the route that step is.
 * Uses cumulative along-route distances, so values stay correct on curved roads
 * (unlike straight-line distance to the maneuver point).
 */
const cumulativeDistancesCache = new WeakMap<object, number[]>();

function getCumulativeDistances(
  coords: [number, number][]
): number[] {
  const cached = cumulativeDistancesCache.get(coords as object);
  if (cached) return cached;
  const cumulative: number[] = [0];
  for (let i = 1; i < coords.length; i++) {
    cumulative.push(cumulative[i - 1] + getDistanceMeters(
      { latitude: coords[i - 1][1], longitude: coords[i - 1][0] },
      { latitude: coords[i][1], longitude: coords[i][0] }
    ));
  }
  cumulativeDistancesCache.set(coords as object, cumulative);
  return cumulative;
}

/** Two passes this close together count as the same road. */
const SAME_ROAD_M = 25;
/** A jump along the route larger than this starts another pass. */
const SAME_PASS_GAP_M = 60;

export function getRouteProgress(
  location: Coordinate,
  geometry: RouteGeometry,
  totalDistanceMeters: number,
  totalDurationSeconds: number,
  steps?: RouteStep[],
  /** alongMeters of the previous fix on this same route (0 at start). */
  previousAlongMeters?: number | null
): RouteProgress {
  const coords = geometry?.coordinates ?? [];
  const fallback: RouteProgress = {
    crossTrackMeters: Infinity,
    remainingDistanceMeters: totalDistanceMeters,
    remainingDurationSeconds: totalDurationSeconds,
    currentStepIndex: 0,
    distanceToNextManeuverMeters: null,
    alongMeters: 0,
  };
  if (coords.length < 2) return fallback;

  const R = 6371000;
  const rad = Math.PI / 180;

  // Cumulative along-route distance at each polyline vertex — cached per
  // geometry: getRouteProgress runs on every navigation GPS tick (1 Hz),
  // and rebuilding this array over hundreds/thousands of vertices each
  // time was pure waste for an unchanged route.
  const cumulative = getCumulativeDistances(coords);
  const totalAlong = cumulative[cumulative.length - 1] || totalDistanceMeters;

  // Project the user onto every segment. A road driven twice (loop,
  // out-and-back, U-turn) gives several equally close projections, one
  // per pass; each pass keeps its closest one.
  let bestCross = Infinity;
  const passes: { cross: number; along: number; lastAlong: number }[] = [];
  for (let i = 0; i < coords.length - 1; i++) {
    const [aLng, aLat] = coords[i];
    const [bLng, bLat] = coords[i + 1];
    const cosLat = Math.cos((((aLat + bLat) / 2) * Math.PI) / 180);
    const abX = (bLng - aLng) * rad * R * cosLat;
    const abY = (bLat - aLat) * rad * R;
    const apX = (location.longitude - aLng) * rad * R * cosLat;
    const apY = (location.latitude - aLat) * rad * R;
    const abLenSq = abX * abX + abY * abY;
    let t = 0;
    if (abLenSq > 0) t = Math.max(0, Math.min(1, (apX * abX + apY * abY) / abLenSq));
    const dx = apX - t * abX;
    const dy = apY - t * abY;
    const cross = Math.sqrt(dx * dx + dy * dy);
    const along = cumulative[i] + t * (cumulative[i + 1] - cumulative[i]);
    if (cross < bestCross) bestCross = cross;
    // Only near-ties can win, so far-away segments are never stored.
    if (cross > bestCross + SAME_ROAD_M) continue;
    const pass = passes[passes.length - 1];
    if (pass && along - pass.lastAlong <= SAME_PASS_GAP_M) {
      pass.lastAlong = along;
      if (cross < pass.cross) {
        pass.cross = cross;
        pass.along = along;
      }
    } else {
      passes.push({ cross, along, lastAlong: along });
    }
  }

  // Of the passes on this road, take the one that continues from where
  // the driver was; without a previous position, the closest.
  let bestAlong = 0;
  let bestScore = Infinity;
  for (const pass of passes) {
    if (pass.cross > bestCross + SAME_ROAD_M) continue;
    const score =
      previousAlongMeters == null ? pass.cross : Math.abs(pass.along - previousAlongMeters);
    if (score < bestScore) {
      bestScore = score;
      bestAlong = pass.along;
    }
  }

  const remainingAlong = Math.max(0, totalAlong - bestAlong);
  // Scale the polyline-derived remainder onto the provider's official route distance
  const scale = totalAlong > 0 ? totalDistanceMeters / totalAlong : 1;
  const remainingDistanceMeters = Math.round(remainingAlong * scale);
  const remainingDurationSeconds = totalDistanceMeters > 0
    ? Math.round(totalDurationSeconds * (remainingDistanceMeters / totalDistanceMeters))
    : Math.round(totalDurationSeconds * (totalAlong > 0 ? remainingAlong / totalAlong : 0));

  // Next step = first step whose maneuver point lies ahead of the user's along-route position.
  // Maneuver along-positions are computed from cumulative step distances (each step's
  // distanceMeters is the length of that step, so maneuvers sit at cumulative boundaries).
  let currentStepIndex = 0;
  let distanceToNextManeuverMeters: number | null = null;
  if (steps && steps.length > 0) {
    // A step's maneuver sits at the START of that step (you turn, then travel the step's
    // distance), so maneuver i is at the cumulative distance of all steps before it.
    // Step 0 is "depart" at position 0 — the next real maneuver is what we report.
    let maneuverAlong = 0;
    let found = false;
    for (let i = 0; i < steps.length; i++) {
      if (i > 0 && maneuverAlong > bestAlong + 10) {
        currentStepIndex = i;
        distanceToNextManeuverMeters = Math.round((maneuverAlong - bestAlong) * scale);
        found = true;
        break;
      }
      maneuverAlong += steps[i].distanceMeters || 0;
    }
    if (!found) {
      currentStepIndex = steps.length - 1;
      distanceToNextManeuverMeters = remainingDistanceMeters;
    }
  }

  return {
    crossTrackMeters: Math.round(bestCross),
    remainingDistanceMeters,
    remainingDurationSeconds,
    currentStepIndex,
    distanceToNextManeuverMeters,
    alongMeters: bestAlong,
  };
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
    // Bump the generation too: a request that ignores its abort
    // signal must still fail the newest-request check on resolve.
    requestCounterByPurpose.set(
      purpose,
      (requestCounterByPurpose.get(purpose) || 0) + 1
    );
  } else {
    for (const [key, entry] of activeRequestsByPurpose.entries()) {
      entry.controller.abort();
      requestCounterByPurpose.set(key, (requestCounterByPurpose.get(key) || 0) + 1);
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
  const purpose: RoutePurpose =
    typeof options === 'string' ? options : options?.purpose || 'destination';
  const callerSignal = typeof options === 'object' ? options?.signal : undefined;
  const rawVia =
    typeof options === 'object' && options?.via &&
    isFinite(options.via.latitude) &&
    isFinite(options.via.longitude)
      ? options.via
      : undefined;
  const partnerPoint = typeof options === 'object' ? options?.partnerPoint : undefined;
  const quick = typeof options === 'object' && options?.quick === true;
  // Effective coordinates actually sent to routing servers: the
  // partner's point (and, for the partner-route view, the shared
  // destination) rounded to the ~110 m grid; own points exact.
  const effectiveOrigin =
    partnerPoint === 'origin' ? roundPartnerCoordinate(origin) : origin;
  const effectiveDestination =
    partnerPoint === 'destination' || partnerPoint === 'origin'
      ? roundPartnerCoordinate(destination)
      : destination;
  const via =
    rawVia && partnerPoint === 'via' ? roundPartnerCoordinate(rawVia) : rawVia;

  // Validate coordinates. Even a rejected/degenerate newest request
  // supersedes the prior same-purpose one (D5): otherwise the slow
  // older fetch resolves afterwards and overwrites this outcome.
  if (
    !isFinite(origin.latitude) ||
    !isFinite(origin.longitude) ||
    !isFinite(destination.latitude) ||
    !isFinite(destination.longitude)
  ) {
    cancelPendingRouteRequest(purpose);
    return null;
  }

  // Same coordinates guard (< 15 meters). Skipped for via journeys:
  // origin ≈ destination says nothing about the trip when a stop sits
  // between them.
  if (!via && getDistanceMeters(origin, destination) < 15) {
    cancelPendingRouteRequest(purpose);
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

  const cacheKey = makeCacheKey(effectiveOrigin, effectiveDestination, via, purpose, partnerPoint);
  // Abort any prior in-flight request for THIS PURPOSE only (never
  // cancels other purposes!) — BEFORE the cache check (D5): a
  // cache-hit fetch used to return while the slow superseded fetch
  // stayed registered and overwrote the cache-hit result on resolve.
  cancelPendingRouteRequest(purpose);
  const cached = routeCache.get(cacheKey);
  // Re-use cached route if less than 60 seconds old
  if (cached && Date.now() - cached.fetchedAt < 60000) {
    // True LRU: touch on hit so eviction drops the coldest entry.
    routeCache.delete(cacheKey);
    routeCache.set(cacheKey, cached);
    return cached;
  }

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
  const waits: ReturnType<typeof setTimeout>[] = [];
  const after = (ms: number) =>
    new Promise<null>((resolve) => waits.push(setTimeout(() => resolve(null), ms)));
  let complete = true;

  try {
    const spanMeters = getDistanceMeters(effectiveOrigin, effectiveDestination);
    // The via stop rides in the middle of the locations array; both
    // engines then return the full origin → via → destination journey.
    const locationsPayload = [
      { lat: effectiveOrigin.latitude, lon: effectiveOrigin.longitude },
      ...(via ? [{ lat: via.latitude, lon: via.longitude }] : []),
      { lat: effectiveDestination.latitude, lon: effectiveDestination.longitude },
    ];

    const fetchValhalla = async (bodyObj: Record<string, unknown>, timeoutMs = 6500): Promise<any | null> => {
      const ctrl = new AbortController();
      const abortRelay = () => ctrl.abort();
      controller.signal.addEventListener('abort', abortRelay, { once: true });
      const t = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetch(VALHALLA_URL, {
          method: 'POST',
          signal: ctrl.signal,
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'User-Agent': 'ParallelDrive/1.0',
          },
          body: JSON.stringify(bodyObj),
        });
        if (!res.ok) return null;
        return await res.json();
      } catch {
        return null;
      } finally {
        clearTimeout(t);
        controller.signal.removeEventListener('abort', abortRelay);
      }
    };

    const fetchOsrm = async (): Promise<RouteOption[]> => {
      // OSRM takes the via as a middle coordinate in the path list.
      // (alternatives are only meaningful for direct journeys — OSRM
      // rejects alternatives combined with waypoints on some builds —
      // so via requests ask for the single route.)
      const coordList = via
        ? `${effectiveOrigin.longitude},${effectiveOrigin.latitude};${via.longitude},${via.latitude};${effectiveDestination.longitude},${effectiveDestination.latitude}`
        : `${effectiveOrigin.longitude},${effectiveOrigin.latitude};${effectiveDestination.longitude},${effectiveDestination.latitude}`;
      const osrmUrl = `${ROUTING_BASE_URL}/route/v1/driving/${coordList}?overview=full&geometries=geojson&steps=true${via || partnerPoint ? '' : '&alternatives=3'}`;
      try {
        const res = await fetch(osrmUrl, {
          signal: controller.signal,
          headers: { Accept: 'application/json', 'User-Agent': 'ParallelDrive/1.0' },
        });
        if (!res.ok) return [];
        const data = await res.json();
        if (data.code !== 'Ok' || !Array.isArray(data.routes)) return [];
        return (data.routes as any[]).map((r, index) => {
          const dist = r.distance ?? 0;
          const dur = calibrateDrivingDurationSeconds(r.duration ?? 0, dist);
          const geo: RouteGeometry = r.geometry ?? {
            type: 'LineString',
            coordinates: [
              [effectiveOrigin.longitude, effectiveOrigin.latitude],
              [effectiveDestination.longitude, effectiveDestination.latitude],
            ],
          };
          // A via journey has one leg per hop; the steps of the whole
          // trip are the legs' steps concatenated (totals on the route
          // object already cover every leg).
          const rawSteps: any[] = Array.isArray(r.legs)
            ? r.legs.flatMap((leg: any) => leg?.steps || [])
            : [];
          const parsedSteps: RouteStep[] = rawSteps.map((st) => {
            const stepName = st.name || '';
            const mType = st.maneuver?.type || 'turn';
            const mModifier = st.maneuver?.modifier;
            const mLoc = st.maneuver?.location || [effectiveOrigin.longitude, effectiveOrigin.latitude];
            const { instruction, icon } = buildManeuverInstruction(
              mType,
              mModifier,
              stepName,
              st.maneuver?.exit
            );
            return {
              name: stepName,
              distanceMeters: Math.round(st.distance || 0),
              durationSeconds: Math.round(st.duration || 0),
              maneuver: { type: mType, modifier: mModifier, location: mLoc, instruction, icon },
            };
          });
          let osrmLegBoundary: number | null = null;
          if (Array.isArray(r.legs) && r.legs.length > 1 && geo.coordinates.length > 2) {
            const target = r.legs[0]?.distance ?? 0;
            let acc = 0; let bestErr = Math.abs(target);
            for (let ci = 1; ci < geo.coordinates.length; ci++) {
              const a = geo.coordinates[ci-1]; const b = geo.coordinates[ci];
              const dLat=(b[1]-a[1])*Math.PI/180; const dLng=(b[0]-a[0])*Math.PI/180*Math.cos((a[1]+b[1])/2*Math.PI/180);
              acc += Math.sqrt(dLat*dLat+dLng*dLng)*6371000;
              const err=Math.abs(acc-target);
              if (err<bestErr){bestErr=err;osrmLegBoundary=ci;}
            }
            if (osrmLegBoundary!==null && (osrmLegBoundary<=0||osrmLegBoundary>=geo.coordinates.length-1)) osrmLegBoundary=null;
          }
          return {
            legBoundaryIndex: osrmLegBoundary,
            id: `osrm-${index}`,
            distanceMeters: dist,
            durationSeconds: dur,
            geometry: geo,
            summary: r.legs?.[0]?.summary || (index === 0 ? 'Fastest Route' : `Alternative Route ${index}`),
            title: index === 0 ? 'Fastest' : `Alt ${index}`,
            deltaDistanceMeters: 0,
            deltaDurationSeconds: 0,
            isPrimary: index === 0,
            steps: parsedSteps,
          } as RouteOption;
        });
      } catch {
        return [];
      }
    };

    // Query Valhalla (fastest + graph alternates) and optional No-Tolls profile in parallel, plus OSRM backup
    // No alternates for partner/via journeys (PR #33): wasted payload,
    // and Valhalla alternates-with-via semantics are unverified — an
    // alternate that doesn't pass the partner must never win the
    // duration sort. Partner requests also get a shorter Valhalla
    // sub-timeout so the sequential OSRM fallback keeps a real
    // budget inside the overall abort.
    const valhallaPrimaryPromise = fetchValhalla(
      {
        locations: locationsPayload,
        costing: 'auto',
        ...(partnerPoint || via ? {} : { alternates: 2 }),
        directions_options: { units: 'kilometers' },
      },
      partnerPoint ? 5000 : 6500
    );
    const valhallaNoTollPromise =
      !partnerPoint && spanMeters > 2500 && !quick
        ? fetchValhalla({
            locations: locationsPayload,
            costing: 'auto',
            costing_options: { auto: { use_tolls: 0.0, use_highways: 0.35 } },
            directions_options: { units: 'kilometers' },
          })
        : Promise.resolve(null);
    // Partner-involving requests go to ONE provider (audit F2):
    // Valhalla primary, OSRM only if Valhalla returns nothing, and
    // no parallel no-tolls variant. Own routes keep the parallel
    // race for speed/calibration.
    let valhallaPrimary: any;
    let valhallaNoToll: any;
    let osrmRoutes: RouteOption[];
    if (partnerPoint) {
      valhallaPrimary = await valhallaPrimaryPromise;
      valhallaNoToll = null;
      osrmRoutes = valhallaPrimary?.trip ? [] : await fetchOsrm();
    } else {
      // The backup is only used when Valhalla has nothing, so a working
      // main route never waits for it.
      const osrmPromise = fetchOsrm();
      const slowBackup = after(SLOW_PRIMARY_MS).then(async () => {
        const routes = await osrmPromise;
        return routes.length > 0 ? routes : valhallaPrimaryPromise;
      });
      const first = await Promise.race([valhallaPrimaryPromise, slowBackup]);
      osrmRoutes = [];
      valhallaNoToll = null;
      if (Array.isArray(first)) {
        valhallaPrimary = null;
        osrmRoutes = first;
        complete = false;
      } else if (first?.trip) {
        valhallaPrimary = first;
        const late = Symbol('late');
        const extra = await Promise.race([
          valhallaNoTollPromise,
          after(NO_TOLL_GRACE_MS).then(() => late),
        ]);
        complete = extra !== late && !quick;
        valhallaNoToll = extra === late ? null : extra;
      } else {
        valhallaPrimary = null;
        [valhallaNoToll, osrmRoutes] = await Promise.all([valhallaNoTollPromise, osrmPromise]);
      }
    }

    // Verify request is still the newest for THIS PURPOSE
    const currentEntry = activeRequestsByPurpose.get(purpose);
    if (!currentEntry || currentEntry.requestId !== reqId) {
      return null;
    }

    const candidateRoutes: RouteOption[] = [];

    if (valhallaPrimary?.trip) {
      const parsedPrimary = parseValhallaTrip(valhallaPrimary.trip, effectiveOrigin, effectiveDestination, 'Fastest', true);
      if (parsedPrimary) candidateRoutes.push(parsedPrimary);

      if (Array.isArray(valhallaPrimary.alternates)) {
        valhallaPrimary.alternates.forEach((altEntry: any, i: number) => {
          const parsedAlt = parseValhallaTrip(
            altEntry?.trip,
            effectiveOrigin,
            effectiveDestination,
            `Alt ${i + 1}`,
            false
          );
          if (parsedAlt) candidateRoutes.push(parsedAlt);
        });
      }
    }

    if (valhallaNoToll?.trip) {
      const parsedNoToll = parseValhallaTrip(
        valhallaNoToll.trip,
        effectiveOrigin,
        effectiveDestination,
        'No Tolls',
        candidateRoutes.length === 0
      );
      if (parsedNoToll) candidateRoutes.push(parsedNoToll);
    }

    // A Valhalla trip that failed to parse (zero length, missing leg
    // shape) leaves no candidates — ask OSRM now rather than returning
    // null for a journey it could have routed (case #26).
    if (candidateRoutes.length === 0 && valhallaPrimary?.trip && osrmRoutes.length === 0) {
      osrmRoutes = await fetchOsrm();
      const entryAfterFallback = activeRequestsByPurpose.get(purpose);
      if (!entryAfterFallback || entryAfterFallback.requestId !== reqId) {
        return null;
      }
    }

    // Only use OSRM as a clean fallback when Valhalla returns no routes.
    // Never mix Valhalla and OSRM duration models side-by-side (their speed profiles differ).
    if (candidateRoutes.length === 0) {
      osrmRoutes.forEach((osrmOpt, idx) => {
        candidateRoutes.push({
          ...osrmOpt,
          isPrimary: idx === 0,
        });
      });
    }

    if (candidateRoutes.length === 0) {
      return null;
    }

    // Rank same-engine candidates strictly by duration ascending so "Fastest" is always shortest ETA
    candidateRoutes.sort((a, b) => a.durationSeconds - b.durationSeconds);

    const primaryOptionRaw = candidateRoutes[0];
    const primaryDistance = primaryOptionRaw.distanceMeters;
    const primaryDuration = primaryOptionRaw.durationSeconds;
    const primaryGeoCoords = primaryOptionRaw.geometry.coordinates;

    const alternatives: RouteOption[] = [{
      ...primaryOptionRaw,
      id: routeFingerprint(primaryOptionRaw.geometry.coordinates, primaryOptionRaw.distanceMeters),
      isPrimary: true,
      title: 'Fastest',
      deltaDistanceMeters: 0,
      deltaDurationSeconds: 0,
    }];

    // Strictly admit only genuine distinct real-road alternatives (never duplicates or wild spurs)
    for (let i = 1; i < candidateRoutes.length && alternatives.length < 3; i++) {
      const cand = candidateRoutes[i];
      if (!isGenuineDistinctAlternative(cand.geometry.coordinates, cand.distanceMeters, primaryGeoCoords, primaryDistance)) {
        continue;
      }
      const alreadyDuplicate = alternatives.some((existing) =>
        !isGenuineDistinctAlternative(
          cand.geometry.coordinates,
          cand.distanceMeters,
          existing.geometry.coordinates,
          existing.distanceMeters
        ) && Math.abs(existing.distanceMeters - cand.distanceMeters) < 400
      );
      if (alreadyDuplicate) continue;

      alternatives.push({
        ...cand,
        id: routeFingerprint(cand.geometry.coordinates, cand.distanceMeters),
        isPrimary: false,
        deltaDistanceMeters: Math.round(cand.distanceMeters - primaryDistance),
        deltaDurationSeconds: Math.round(cand.durationSeconds - primaryDuration),
      });
    }

    // Re-normalize deltas and indices after deduplication
    const firstOption = alternatives[0];
    if (alternatives.length > 1 && firstOption) {
      const rest = alternatives.slice(1).sort((a, b) => a.durationSeconds - b.durationSeconds);
      const sorted = [firstOption, ...rest].slice(0, 3);
      alternatives.splice(0, alternatives.length, ...sorted.map((opt, idx) => ({
        ...opt,
        // Keep the corridor fingerprint id — do NOT reassign by rank, or selections break on refetch.
        id: opt.id && opt.id.startsWith('route-') ? opt.id : routeFingerprint(opt.geometry.coordinates, opt.distanceMeters),
        isPrimary: idx === 0,
        deltaDistanceMeters: Math.round(opt.distanceMeters - firstOption.distanceMeters),
        deltaDurationSeconds: Math.round(opt.durationSeconds - firstOption.durationSeconds),
      })));
    }

    const primaryOption = alternatives[0];
    const result: RouteResult = {
      distanceMeters: primaryOption?.distanceMeters ?? primaryDistance,
      durationSeconds: primaryOption?.durationSeconds ?? primaryDuration,
      geometry: primaryOption?.geometry ?? {
        type: 'LineString',
        coordinates: [
          [effectiveOrigin.longitude, effectiveOrigin.latitude],
          [effectiveDestination.longitude, effectiveDestination.latitude],
        ],
      },
      fetchedAt: Date.now(),
      alternatives,
      selectedRouteId: primaryOption?.id,
      steps: primaryOption?.steps,
      legBoundaryIndex: primaryOption?.legBoundaryIndex ?? null,
    };

    // A result with options still missing is not served again.
    if (!complete) return result;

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
    waits.forEach(clearTimeout);
    // Requests nobody is waiting for any more.
    controller.abort();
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
