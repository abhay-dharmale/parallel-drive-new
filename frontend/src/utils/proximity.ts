export interface ProximityResult {
  /** Raw direct geographic distance in meters (unrounded in calculation layer) */
  distanceMeters: number;
  /** Bearing direction: 8 compass points or 'NEARBY' if within jitter radius */
  direction: 'N' | 'NE' | 'E' | 'SE' | 'S' | 'SW' | 'W' | 'NW' | 'NEARBY';
  /** True if within the nearby threshold where bearing is suppressed */
  isNearby: boolean;
  /** Raw bearing in degrees clockwise from north (0-360), or null if nearby */
  bearingDegrees: number | null;
}

/**
 * Sensible near-location threshold in meters.
 * Mobile GPS accuracy with balanced power typically has an uncertainty of ~15-30m.
 * Below 35m, relative bearing fluctuates wildly due to measurement jitter and cannot
 * reliably determine whether a partner is 'NE' vs 'SW'.
 */
export const NEARBY_THRESHOLD_METERS = 35;

/**
 * Haversine distance + bearing between two GPS coordinates.
 * Returns raw, unrounded distance in meters.
 * Suppresses unstable bearing below NEARBY_THRESHOLD_METERS.
 * All calculations happen locally — partner NEVER sees raw coords in UI.
 */
export function calculateProximity(
  myLat: number,
  myLng: number,
  partnerLat: number,
  partnerLng: number
): ProximityResult {
  const R = 6371000; // Earth radius in meters

  const dLat = ((partnerLat - myLat) * Math.PI) / 180;
  const dLng = ((partnerLng - myLng) * Math.PI) / 180;

  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((myLat * Math.PI) / 180) *
      Math.cos((partnerLat * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  const distanceMeters = R * c;

  const isNearby = distanceMeters < NEARBY_THRESHOLD_METERS;

  if (isNearby) {
    return {
      distanceMeters,
      direction: 'NEARBY',
      isNearby: true,
      bearingDegrees: null,
    };
  }

  // Bearing (degrees from north, clockwise)
  const y =
    Math.sin(dLng) *
    Math.cos((partnerLat * Math.PI) / 180);
  const x =
    Math.cos((myLat * Math.PI) / 180) *
      Math.sin((partnerLat * Math.PI) / 180) -
    Math.sin((myLat * Math.PI) / 180) *
      Math.cos((partnerLat * Math.PI) / 180) *
      Math.cos(dLng);

  const bearing = (Math.atan2(y, x) * 180) / Math.PI;
  const normalizedBearing = (bearing + 360) % 360;

  const directions = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const;
  const index = Math.round(normalizedBearing / 45) % 8;
  const direction = directions[index];

  return {
    distanceMeters,
    direction,
    isNearby: false,
    bearingDegrees: normalizedBearing,
  };
}

/**
 * Format direct geographic distance for UI presentation.
 * - Under 30m: '< 30 m' (avoids false claim of pinpoint sub-meter precision)
 * - Under 1000m: e.g. '240 m'
 * - 1km and above: e.g. '1.4 km', '12.4 km'
 */
export function formatDistance(distanceMeters: number | null | undefined): string {
  if (distanceMeters === null || distanceMeters === undefined || isNaN(distanceMeters)) {
    return '—';
  }
  if (distanceMeters < 30) {
    return '< 30 m';
  }
  if (distanceMeters < 1000) {
    return `${Math.round(distanceMeters)} m`;
  }
  const km = distanceMeters / 1000;
  return `${km.toFixed(1)} km`;
}

/**
 * Human-readable relative direction label.
 * e.g. "North-east of you", "In the same area"
 */
export function formatRelativeDirection(
  direction: ProximityResult['direction'] | string | null | undefined,
  isNearby?: boolean
): string {
  if (!direction || isNearby || direction === 'NEARBY') {
    return 'In the same area';
  }
  const map: Record<string, string> = {
    N: 'North of you',
    NE: 'North-east of you',
    E: 'East of you',
    SE: 'South-east of you',
    S: 'South of you',
    SW: 'South-west of you',
    W: 'West of you',
    NW: 'North-west of you',
  };
  return map[direction] ?? 'Nearby';
}

/** Direction emoji for compass bearing */
export function directionEmoji(dir: string | null | undefined): string {
  if (!dir) return '📍';
  const map: Record<string, string> = {
    N: '⬆️',
    NE: '↗️',
    E: '➡️',
    SE: '↘️',
    S: '⬇️',
    SW: '↙️',
    W: '⬅️',
    NW: '↖️',
    NEARBY: '📍',
  };
  return map[dir] ?? '📍';
}

/** Format duration in seconds to e.g. "28 min", "1 h 12 min", or "Under 1 min" */
export function formatEta(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || isNaN(seconds)) {
    return '—';
  }
  if (seconds <= 45) return 'Under 1 min';
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `About ${mins} min`;
  const hrs = Math.floor(mins / 60);
  const remainingMins = mins % 60;
  return remainingMins > 0 ? `About ${hrs} h ${remainingMins} min` : `About ${hrs} h`;
}

/** Format duration in seconds to m:ss (for music playback) */
export function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}
