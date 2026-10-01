export interface GeocodingResult {
  name: string;
  displayName: string;
  lat: number;
  lng: number;
}

// 1 req/sec rate limiting (Nominatim policy)
let lastRequestTime = 0;
const MIN_INTERVAL_MS = 1100;
const REQUEST_TIMEOUT_MS = 7000;

async function throttledFetch(url: string): Promise<Response> {
  const now = Date.now();
  const wait = MIN_INTERVAL_MS - (now - lastRequestTime);
  if (wait > 0) {
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  lastRequestTime = Date.now();

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    return await fetch(url, {
    headers: {
      // Required by Nominatim usage policy
      'User-Agent': 'ParallelDrive/1.0 (https://github.com/paralleldrive)',
      Accept: 'application/json',
    },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Search for places using Nominatim (OpenStreetMap) free geocoding.
 * Debounce at 800ms on the call site — this only rate-limits at 1 req/sec.
 */
export async function searchPlaces(query: string): Promise<GeocodingResult[]> {
  if (query.trim().length < 2) return [];

  try {
    const encoded = encodeURIComponent(query.trim());
    const url = `https://nominatim.openstreetmap.org/search?q=${encoded}&format=json&limit=5&addressdetails=1`;

    const response = await throttledFetch(url);
    if (!response.ok) throw new Error(`Nominatim ${response.status}`);

    const data: Array<{
      place_id: number;
      display_name: string;
      lat: string;
      lon: string;
      name?: string;
      address?: { road?: string; city?: string; town?: string; village?: string; country?: string };
    }> = await response.json();

    return data.map((item) => {
      const parts = item.display_name.split(', ');
      const shortName = parts.slice(0, 2).join(', ');
      return {
        name: shortName,
        displayName: item.display_name,
        lat: parseFloat(item.lat),
        lng: parseFloat(item.lon),
      };
    });
  } catch (err) {
    console.warn('[geocoding] search failed:', (err as Error).message);
    return [];
  }
}

/**
 * Reverse geocode a coordinate to a human-readable place name.
 */
export async function reverseGeocode(
  lat: number,
  lng: number
): Promise<string | null> {
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lng}&format=json`;
    const response = await throttledFetch(url);
    if (!response.ok) return null;

    const data: { display_name?: string } = await response.json();
    if (!data.display_name) return null;

    const parts = data.display_name.split(', ');
    return parts.slice(0, 3).join(', ');
  } catch {
    return null;
  }
}
