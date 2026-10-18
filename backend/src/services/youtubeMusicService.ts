import redisService from './redisService';

const AUDIUS_BASE_URL = 'https://api.audius.co/v1';
const REQUEST_TIMEOUT_MS = 8_000;

export interface SongResult {
  id: string;
  title: string;
  artist: string;
  thumbnail: string;
  duration: number;
  source: 'audius';
}

function headers(): Record<string, string> {
  const key = process.env.AUDIUS_API_KEY;
  return key ? { 'X-API-Key': key } : {};
}

async function audiusFetch<T>(path: string, params?: Record<string, string>): Promise<T> {
  const url = new URL(`${AUDIUS_BASE_URL}${path}`);
  Object.entries(params ?? {}).forEach(([key, value]) => url.searchParams.set(key, value));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      headers: headers(),
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(`Audius request failed: ${response.status}`);
    }

    return (await response.json()) as T;
  } catch (error) {
    if ((error as Error).name === 'AbortError') {
      throw new Error('Audius request timed out');
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

type AudiusTrack = {
  id: string;
  title?: string;
  user?: { name?: string; handle?: string };
  artwork?: { '150x150'?: string; '480x480'?: string; '1000x1000'?: string } | null;
  duration?: number;
  is_streamable?: boolean;
  is_stream_gated?: boolean;
  stream_conditions?: Record<string, unknown> | null;
  access?: { stream?: boolean } | null;
};

type AudiusEnvelope<T> = { data: T };

function isFreeToStream(track: AudiusTrack): boolean {
  // Only expose tracks that Audius marks as streamable and that are not
  // behind a purchase/token/access gate. This prevents the UI from offering
  // tracks that will fail later because they require payment or gated access.
  return (
    track.is_streamable === true &&
    track.access?.stream === true &&
    track.is_stream_gated !== true &&
    !track.stream_conditions
  );
}

function mapTrack(track: AudiusTrack): SongResult {
  return {
    id: track.id,
    title: track.title ?? 'Unknown Title',
    artist: track.user?.name ?? track.user?.handle ?? 'Unknown Artist',
    thumbnail:
      track.artwork?.['150x150'] ??
      track.artwork?.['480x480'] ??
      track.artwork?.['1000x1000'] ??
      '',
    duration: track.duration ?? 0,
    source: 'audius',
  };
}

export async function searchSongs(query: string): Promise<SongResult[]> {
  const safe = query.trim().slice(0, 120);
  if (!safe) return [];

  const cacheKey = `audius:search:v2:${safe.toLowerCase()}`;
  const cached = await redisService.get(cacheKey);
  if (cached) return (typeof cached === 'string' ? JSON.parse(cached) : cached) as SongResult[];

  const response = await audiusFetch<AudiusEnvelope<AudiusTrack[]>>('/tracks/search', {
    query: safe,
    limit: '12',
    sort_method: 'relevant',
  });

  const results = (response.data ?? [])
    .filter(
      (track) =>
        track.id &&
        track.duration &&
        track.duration > 0 &&
        isFreeToStream(track)
    )
    .map(mapTrack);

  await redisService.set(cacheKey, JSON.stringify(results), 900);
  return results;
}

export async function getAudioUrl(trackId: string, forceRefresh = false): Promise<string> {
  if (!/^[a-zA-Z0-9_-]{3,64}$/.test(trackId)) {
    throw new Error('Invalid Audius track ID');
  }

  const cacheKey = `audius:stream:${trackId}`;
  if (!forceRefresh) {
    const cached = await redisService.get(cacheKey);
    if (cached) return cached;
  }

  // The stream endpoint redirects to an Audius content node. Returning the
  // final URL lets the phone stream directly instead of proxying audio through Render.
  const url = new URL(`${AUDIUS_BASE_URL}/tracks/${trackId}/stream`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { ...headers(), Range: 'bytes=0-1' },
      redirect: 'follow',
      signal: controller.signal,
    });

    if (!response.ok || !response.url) {
      throw new Error(`Audius stream unavailable: ${response.status}`);
    }

    const finalUrl = response.url;
    await response.body?.cancel();
    // Cache for 180s (3 minutes) to avoid stale content-node session expiration
    await redisService.set(cacheKey, finalUrl, 180);
    return finalUrl;
  } catch (error) {
    if ((error as Error).name === 'AbortError') {
      throw new Error('Audius stream lookup timed out');
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function invalidateAudioUrl(trackId: string): Promise<void> {
  const cacheKey = `audius:stream:${trackId}`;
  await redisService.del(cacheKey);
}

export async function getTrackInfo(trackId: string): Promise<SongResult> {
  const cacheKey = `audius:track:v2:${trackId}`;
  const cached = await redisService.get(cacheKey);
  if (cached) return (typeof cached === 'string' ? JSON.parse(cached) : cached) as SongResult;

  const response = await audiusFetch<AudiusEnvelope<AudiusTrack>>(`/tracks/${trackId}`);
  if (!isFreeToStream(response.data)) {
    throw new Error('Track is not available for free streaming');
  }

  const info = mapTrack(response.data);
  await redisService.set(cacheKey, JSON.stringify(info), 3600);
  return info;
}
