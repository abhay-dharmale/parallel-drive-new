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
 * Search for places quickly using Photon (Komoot/OSM, zero forced client sleep)
 * with Nominatim as automatic fallback, plus in-memory caching and abort support.
 */
export async function searchPlaces(
  query: string,
  bias?: { latitude: number; longitude: number } | null
): Promise<GeocodingResult[]> {
  const trimmed = query.trim().toLowerCase();
  if (trimmed.length < 2) return [];

  // Cache is keyed without bias; biased and unbiased results for the same text can
  // differ, so only use the cache when no bias is requested.
  if (!bias && recentSearchCache.has(trimmed)) {
    return recentSearchCache.get(trimmed)!;
  }

  // 2. Cancel any pending search request
  if (activeSearchAbortController) {
    activeSearchAbortController.abort();
  }
  activeSearchAbortController = new AbortController();
  const currentSignal = activeSearchAbortController.signal;

  const cacheAndReturn = (items: GeocodingResult[]): GeocodingResult[] => {
    if (items.length > 0) {
      if (recentSearchCache.size >= MAX_CACHE_SIZE) {
        const firstKey = recentSearchCache.keys().next().value;
        if (firstKey) recentSearchCache.delete(firstKey);
      }
      recentSearchCache.set(trimmed, items);
    }
    return items;
  };

  try {
    const encoded = encodeURIComponent(query.trim());

    // Primary fast search: Photon API (~100-250ms, no 1000ms forced delay)
    try {
      const photonController = new AbortController();
      const photonTimeout = setTimeout(() => photonController.abort(), REQUEST_TIMEOUT_MS);
      const onParentAbort = () => photonController.abort();
      currentSignal.addEventListener?.('abort', onParentAbort);

      try {
        // Location bias: without it, Photon can return a same-named place in another
      // city/state, and picking it silently routes the user to the wrong town.
      // Round the bias to ~2 decimals (~1.1 km grid, audit Low):
      // exact GPS must not leave the phone for a place search;
      // city-level bias is all ranking needs.
      const coarseBias = bias
        ? {
            latitude: Math.round(bias.latitude * 100) / 100,
            longitude: Math.round(bias.longitude * 100) / 100,
          }
        : null;
      const biasParams = coarseBias ? `&lat=${coarseBias.latitude}&lon=${coarseBias.longitude}` : '';
      const photonUrl = `https://photon.komoot.io/api/?q=${encoded}&limit=6&lang=en${biasParams}`;
        const photonRes = await fetch(photonUrl, {
          headers: { Accept: 'application/json' },
          signal: photonController.signal,
        });
        if (photonRes.ok) {
          const json: {
            features?: Array<{
              geometry?: { coordinates?: [number, number] };
              properties?: {
                name?: string;
                street?: string;
                housenumber?: string;
                locality?: string;
                city?: string;
                town?: string;
                village?: string;
                district?: string;
                state?: string;
                country?: string;
              };
            }>;
          } = await photonRes.json();

          const mapped: GeocodingResult[] = [];
          const seen = new Set<string>();
          for (const feat of json.features || []) {
            const coords = feat.geometry?.coordinates;
            if (!coords || coords.length < 2) continue;
            const [lng, lat] = coords;
            if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;

            const p = feat.properties || {};
            const primary =
              p.name ||
              [p.housenumber, p.street].filter(Boolean).join(' ') ||
              p.locality ||
              p.city ||
              p.town ||
              p.village ||
              p.state ||
              'Pinned location';
            const secondary = [p.city || p.town || p.village || p.district, p.state, p.country]
              .filter((part, idx, arr) => Boolean(part) && part !== primary && arr.indexOf(part) === idx)
              .slice(0, 2)
              .join(', ');
            const dedupeKey = `${primary.toLowerCase()}|${lat.toFixed(3)}|${lng.toFixed(3)}`;
            if (seen.has(dedupeKey)) continue;
            seen.add(dedupeKey);

            mapped.push({
              name: secondary ? `${primary}, ${secondary.split(',')[0].trim()}` : primary,
              displayName: secondary ? `${primary}, ${secondary}` : primary,
              lat,
              lng,
            });
            if (mapped.length >= 5) break;
          }

          if (mapped.length > 0) {
            return cacheAndReturn(mapped);
          }
        }
      } finally {
        clearTimeout(photonTimeout);
        currentSignal.removeEventListener?.('abort', onParentAbort);
      }
    } catch (photonErr: any) {
      if (photonErr?.name === 'AbortError' && currentSignal.aborted) {
        return [];
      }
    }

    if (currentSignal.aborted) return [];

    // Fallback: Nominatim (OpenStreetMap)
    const coarseLat = bias ? Math.round(bias.latitude * 100) / 100 : 0;
    const coarseLng = bias ? Math.round(bias.longitude * 100) / 100 : 0;
    const url = `https://nominatim.openstreetmap.org/search?q=${encoded}&format=json&limit=5&addressdetails=1${bias ? `&viewbox=${coarseLng - 1.5},${coarseLat + 1.5},${coarseLng + 1.5},${coarseLat - 1.5}` : ''}`;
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

    return cacheAndReturn(results);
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
