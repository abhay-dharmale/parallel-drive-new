export interface GeocodingResult {
  name: string;
  displayName: string;
  lat: number;
  lng: number;
}

// In-memory query cache for instant responses on recent searches
const recentSearchCache = new Map<string, GeocodingResult[]>();
const MAX_CACHE_SIZE = 25;

let activeSearchAbortController: AbortController | null = null;

// 1 req/sec rate limiting (Nominatim policy)
let lastRequestTime = 0;
const MIN_INTERVAL_MS = 1000;
const REQUEST_TIMEOUT_MS = 6000;

async function throttledFetch(url: string, signal?: AbortSignal): Promise<Response> {
  const now = Date.now();
  const wait = MIN_INTERVAL_MS - (now - lastRequestTime);
  if (wait > 0) {
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  lastRequestTime = Date.now();

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);

  // If external signal aborts, forward to internal controller
  if (signal) {
    if (typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', () => controller.abort());
    } else {
      (signal as any).onabort = () => controller.abort();
    }
  }

  try {
    return await fetch(url, {
      headers: {
        'User-Agent': 'ParallelDrive/1.0',
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
  } catch (err) {
    console.warn('[geocoding] throttledFetch error for url:', url, err);
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Search for places using Nominatim (OpenStreetMap) free geocoding.
 * Includes in-memory caching and automatic stale request cancellation.
 */
export async function searchPlaces(query: string): Promise<GeocodingResult[]> {
  const trimmed = query.trim().toLowerCase();
  if (trimmed.length < 2) return [];

  // 1. Check in-memory cache
  if (recentSearchCache.has(trimmed)) {
    return recentSearchCache.get(trimmed)!;
  }

  // 2. Cancel any pending search request
  if (activeSearchAbortController) {
    activeSearchAbortController.abort();
  }
  activeSearchAbortController = new AbortController();
  const currentSignal = activeSearchAbortController.signal;

  try {
    const encoded = encodeURIComponent(query.trim());
    const url = `https://nominatim.openstreetmap.org/search?q=${encoded}&format=json&limit=5&addressdetails=1`;

    const response = await throttledFetch(url, currentSignal);
    if (!response.ok) throw new Error(`Nominatim ${response.status}`);

    const data: Array<{
      place_id: number;
      display_name: string;
      lat: string;
      lon: string;
      name?: string;
      address?: { road?: string; city?: string; town?: string; village?: string; country?: string };
    }> = await response.json();

    const results: GeocodingResult[] = data.map((item) => {
      const parts = item.display_name.split(', ');
      const shortName = parts.slice(0, 2).join(', ');
      return {
        name: shortName,
        displayName: item.display_name,
        lat: parseFloat(item.lat),
        lng: parseFloat(item.lon),
      };
    });

    // Cache the result
    if (recentSearchCache.size >= MAX_CACHE_SIZE) {
      const firstKey = recentSearchCache.keys().next().value;
      if (firstKey) recentSearchCache.delete(firstKey);
    }
    recentSearchCache.set(trimmed, results);

    return results;
  } catch (err) {
    if ((err as Error).name === 'AbortError') {
      return [];
    }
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
