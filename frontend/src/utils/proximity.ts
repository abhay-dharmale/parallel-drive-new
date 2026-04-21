export interface ProximityResult {
  distance: number;    // km, one decimal place
  direction: string;   // 'N' | 'NE' | 'E' | 'SE' | 'S' | 'SW' | 'W' | 'NW'
  etaMinutes: number;  // rough ETA assuming 50 km/h average
}

/**
 * Haversine distance + bearing between two GPS coordinates.
 * All calculations happen locally — partner NEVER sees raw coords.
 */
export function calculateProximity(
  myLat: number,
  myLng: number,
  partnerLat: number,
  partnerLng: number
): ProximityResult {
  const R = 6371; // Earth radius in km

  const dLat = ((partnerLat - myLat) * Math.PI) / 180;
  const dLng = ((partnerLng - myLng) * Math.PI) / 180;

  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((myLat * Math.PI) / 180) *
      Math.cos((partnerLat * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  const distance = Math.round(R * c * 10) / 10; // one decimal km

  // Bearing (degrees from north, clockwise)
  const bearing =
    (Math.atan2(
      Math.sin(((partnerLng - myLng) * Math.PI) / 180) *
        Math.cos((partnerLat * Math.PI) / 180),
      Math.cos((myLat * Math.PI) / 180) *
        Math.sin((partnerLat * Math.PI) / 180) -
        Math.sin((myLat * Math.PI) / 180) *
          Math.cos((partnerLat * Math.PI) / 180) *
          Math.cos(((partnerLng - myLng) * Math.PI) / 180)
    ) *
      180) /
    Math.PI;

  const normalizedBearing = (bearing + 360) % 360;
  const directions = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const;
  const direction = directions[Math.round(normalizedBearing / 45) % 8];

  // ETA: rough estimate at 50 km/h city driving average
  const etaMinutes = distance < 0.1 ? 0 : Math.max(1, Math.round((distance / 50) * 60));

  return { distance, direction, etaMinutes };
}

/** Direction emoji for compass bearing */
export function directionEmoji(dir: string): string {
  const map: Record<string, string> = {
    N: '⬆️', NE: '↗️', E: '➡️', SE: '↘️',
    S: '⬇️', SW: '↙️', W: '⬅️', NW: '↖️',
  };
  return map[dir] ?? '📍';
}

/** Format duration in seconds to m:ss */
export function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}
