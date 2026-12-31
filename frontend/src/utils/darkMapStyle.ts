/**
 * darkMapStyle.ts — navy dark basemap (design audit mockup 3).
 *
 * OpenFreeMap's stock "dark" style is near-black: roads are
 * almost invisible at night. This recolours that style to the
 * app's navy base (#0B1226) with lighter roads (#26304F minor,
 * #3A4670 major) and readable labels. Same tiles, same sources,
 * same attribution — only paint colours change.
 *
 * The style JSON is fetched once per app session and cached;
 * any failure falls back to the stock dark style URL, so the
 * map can never break because of this.
 */

export const DARK_MAP_STYLE_URL = 'https://tiles.openfreemap.org/styles/dark';

type StyleLayer = {
  id?: string;
  type?: string;
  paint?: Record<string, unknown>;
  [key: string]: unknown;
};

export type MapStyleSpec = {
  layers?: StyleLayer[];
  [key: string]: unknown;
};

const BASE = '#0B1226';
const WATER = '#0E1B36';
const LAND = '#101A33';
const PARK = '#12241F';
const BUILDING = '#131E3A';
const ROAD_MINOR = '#26304F';
const ROAD_MAJOR = '#3A4670';
const ROAD_CASING = '#46538A';
const LABEL = '#A8B2D1';
const LABEL_HALO = 'rgba(6,10,28,0.85)';

function paintFor(layer: StyleLayer): Record<string, unknown> | null {
  const id = layer.id ?? '';
  // First: road-name layers are called highway_name_*, and must not
  // be taken for the road lines below.
  if (layer.type === 'symbol')
    return { 'text-color': LABEL, 'text-halo-color': LABEL_HALO };
  if (id === 'background') return { 'background-color': BASE };
  if (id === 'water' || id === 'waterway')
    return id === 'water' ? { 'fill-color': WATER } : { 'line-color': WATER };
  if (id.startsWith('landcover_wood') || id === 'landuse_park')
    return { 'fill-color': PARK };
  if (id.startsWith('landcover') || id.startsWith('landuse'))
    return { 'fill-color': LAND };
  if (id === 'building')
    return { 'fill-color': BUILDING, 'fill-outline-color': ROAD_MINOR };
  if (id.includes('motorway_inner') || id.includes('major_inner'))
    return { 'line-color': ROAD_MAJOR };
  if (id.includes('casing')) return { 'line-color': ROAD_CASING };
  if (
    id.startsWith('highway') ||
    id.startsWith('road_') ||
    id.startsWith('aeroway') ||
    id.startsWith('railway')
  ) {
    return layer.type === 'fill'
      ? { 'fill-color': ROAD_MINOR }
      : { 'line-color': ROAD_MINOR };
  }
  if (id.startsWith('boundary')) return { 'line-color': ROAD_CASING };
  return null;
}

/** Pure recolour: returns a new style object, input untouched. */
export function navyDarkMapStyle(style: MapStyleSpec): MapStyleSpec {
  if (!style || !Array.isArray(style.layers)) return style;
  return {
    ...style,
    layers: style.layers.map((layer) => {
      const paint = paintFor(layer);
      if (!paint) return layer;
      return { ...layer, paint: { ...(layer.paint ?? {}), ...paint } };
    }),
  };
}

let cached: Promise<MapStyleSpec | null> | null = null;
let ready: MapStyleSpec | null = null;

/** The recoloured style if it is already here, else null. */
export function navyDarkMapStyleNow(): MapStyleSpec | null {
  return ready;
}

/**
 * Fetch + recolour once per session. Resolves null on any
 * failure (caller keeps the stock URL). Never rejects. A failure
 * is not kept: the next call tries again.
 */
export function loadNavyDarkMapStyle(
  fetchImpl: typeof fetch = fetch
): Promise<MapStyleSpec | null> {
  if (!cached) {
    cached = (async () => {
      try {
        const res = await fetchImpl(DARK_MAP_STYLE_URL);
        if (!res.ok) return null;
        const json = (await res.json()) as MapStyleSpec;
        if (!json || !Array.isArray(json.layers)) return null;
        ready = navyDarkMapStyle(json);
        return ready;
      } catch {
        return null;
      }
    })().then((style) => {
      if (!style) cached = null;
      return style;
    });
  }
  return cached;
}
