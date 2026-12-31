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
const REQUEST_TIMEOUT_MS = 3500;

// The fast server did not answer: go straight to the backup for a while
// instead of waiting for it again on every letter typed.
const FAST_SERVER_REST_MS = 60_000;
let fastServerRestUntil = 0;

let trouble = false;
/**
 * The last finished search could not ask every server, so an empty
 * answer does not mean the place does not exist.
 */
export function searchHadTrouble(): boolean {
  return trouble;
}

// Each request reserves the next free slot, so requests started
// together queue 1s apart instead of all waiting for the same moment.
let throttleTail: Promise<void> = Promise.resolve();

export async function nominatimFetch(url: string, signal?: AbortSignal): Promise<Response> {
  const turn = throttleTail.then(async () => {
    // A superseded search gives its slot up instead of using it.
    if (signal?.aborted) return;
    const wait = MIN_INTERVAL_MS - (Date.now() - lastRequestTime);
    if (wait > 0) await new Promise<void>((resolve) => setTimeout(resolve, wait));
    if (!signal?.aborted) lastRequestTime = Date.now();
  });
  throttleTail = turn;
  await turn;
  if (signal?.aborted) {
    const aborted = new Error('Aborted');
    aborted.name = 'AbortError';
    throw aborted;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  const onAbort = () => controller.abort();
  signal?.addEventListener?.('abort', onAbort);
  try {
    return await fetch(url, {
      headers: {
        'User-Agent': 'ParallelDrive/1.0',
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener?.('abort', onAbort);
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

  // Bias rounded to ~2 decimals (~1.1 km grid, audit Low): exact GPS
  // must not leave the phone for a place search; city-level bias is
  // all ranking needs. The same grid keys the cache — "Station" near
  // Pune is a different answer from "Station" near Delhi.
  const coarseBias = bias
    ? {
        latitude: Math.round(bias.latitude * 100) / 100,
        longitude: Math.round(bias.longitude * 100) / 100,
      }
    : null;
  const cacheKey = coarseBias
    ? `${trimmed}|${coarseBias.latitude},${coarseBias.longitude}`
    : trimmed;
  const cached = recentSearchCache.get(cacheKey);
  if (cached) return cached;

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
      recentSearchCache.set(cacheKey, items);
    }
    return items;
  };

  try {
    const encoded = encodeURIComponent(query.trim());

    // Primary fast search: Photon API (~100-250ms, no 1000ms forced delay)
    let fastServerAnswered = false;
    if (Date.now() >= fastServerRestUntil) try {
      const photonController = new AbortController();
      const photonTimeout = setTimeout(() => photonController.abort(), REQUEST_TIMEOUT_MS);
      const onParentAbort = () => photonController.abort();
      currentSignal.addEventListener?.('abort', onParentAbort);

      try {
        // Location bias: without it, Photon can return a same-named place in another
      // city/state, and picking it silently routes the user to the wrong town.
      const biasParams = coarseBias ? `&lat=${coarseBias.latitude}&lon=${coarseBias.longitude}` : '';
      const photonUrl = `https://photon.komoot.io/api/?q=${encoded}&limit=6&lang=en${biasParams}`;
        const photonRes = await fetch(photonUrl, {
          headers: { Accept: 'application/json' },
          signal: photonController.signal,
        });
        if (photonRes.ok) {
          fastServerAnswered = true;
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
            trouble = false;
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
      fastServerRestUntil = Date.now() + FAST_SERVER_REST_MS;
    }

    if (currentSignal.aborted) return [];

    // Fallback: Nominatim (OpenStreetMap)
    const url = `https://nominatim.openstreetmap.org/search?q=${encoded}&format=json&limit=5&addressdetails=1${coarseBias ? `&viewbox=${coarseBias.longitude - 1.5},${coarseBias.latitude + 1.5},${coarseBias.longitude + 1.5},${coarseBias.latitude - 1.5}` : ''}`;
    const response = await nominatimFetch(url, currentSignal);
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
    }).filter((item) => Number.isFinite(item.lat) && Number.isFinite(item.lng));

    trouble = !fastServerAnswered;
    return cacheAndReturn(results);
  } catch (err) {
    if ((err as Error).name === 'AbortError') {
      return [];
    }
    trouble = true;
    // Name only: messages can carry the URL, i.e. the query and area.
    console.warn('[geocoding] search failed:', (err as Error).name);
    return [];
  }
}
