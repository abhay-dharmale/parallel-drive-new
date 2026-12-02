/**
 * defaultTracks.ts
 *
 * Per-source default (trending/popular) content for the music tabs, plus
 * a direct-to-Audius search fallback.
 *
 * Rules enforced here:
 * - Each source's default list comes from THAT source's own charts —
 *   never another catalog relabelled (the Spotify tab previously showed
 *   iTunes previews and Audius songs as "TOP SPOTIFY TRACKS").
 * - Audius never depends solely on our backend: the public Audius API is
 *   free and keyless, so search/trending/stream all have a direct path
 *   when the backend is slow, stale, or down.
 */

import { Song } from '../../context/AppContext';
import { authFetch } from '../supabaseClient';
import { getValidSpotifyAccessToken } from './spotifyAuthService';

const AUDIUS_API = 'https://api.audius.co/v1';

type AudiusTrackJson = {
  id: string;
  title?: string;
  user?: { name?: string; handle?: string };
  artwork?: { '150x150'?: string; '480x480'?: string } | null;
  duration?: number;
  is_streamable?: boolean;
  is_stream_gated?: boolean;
  stream_conditions?: Record<string, unknown> | null;
  access?: { stream?: boolean } | null;
};

function mapAudiusTrack(track: AudiusTrackJson): Song | null {
  const freeToStream =
    track.is_streamable === true &&
    track.access?.stream === true &&
    track.is_stream_gated !== true &&
    !track.stream_conditions;
  if (!track.id || !track.duration || track.duration <= 0 || !freeToStream) {
    return null;
  }
  return {
    id: track.id,
    title: track.title ?? 'Unknown Title',
    artist: track.user?.name ?? track.user?.handle ?? 'Unknown Artist',
    thumbnail: track.artwork?.['150x150'] ?? track.artwork?.['480x480'] ?? '',
    duration: track.duration,
    source: 'audius',
  };
}

function mapAudiusList(data: unknown): Song[] {
  const items = (data as { data?: AudiusTrackJson[] })?.data;
  if (!Array.isArray(items)) return [];
  return items.map(mapAudiusTrack).filter((s): s is Song => s !== null);
}

/** Direct Audius search — used when the backend search fails or is empty. */
export async function searchAudiusDirect(query: string): Promise<Song[]> {
  const url = `${AUDIUS_API}/tracks/search?query=${encodeURIComponent(query)}&app_name=ParallelDrive&limit=15&sort_method=relevant`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Audius search failed: ${res.status}`);
  return mapAudiusList(await res.json());
}

/** Audius charts: backend first (cached), direct API as fallback. */
export async function fetchAudiusTrending(): Promise<Song[]> {
  try {
    const res = await authFetch('/api/music/trending?source=audius');
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data) && data.length > 0) return data as Song[];
    }
  } catch {
    // fall through to direct
  }
  const res = await fetch(`${AUDIUS_API}/tracks/trending?app_name=ParallelDrive&limit=15&time=week`);
  if (!res.ok) throw new Error(`Audius trending failed: ${res.status}`);
  return mapAudiusList(await res.json());
}

/** YouTube charts: backend only (the Data API key lives server-side). */
export async function fetchYouTubeTrending(): Promise<Song[]> {
  const res = await authFetch('/api/music/trending?source=youtube');
  if (!res.ok) {
    throw new Error('YouTube trending is unavailable right now');
  }
  const data = await res.json();
  return Array.isArray(data) ? (data as Song[]) : [];
}

function mapSpotifyTrack(item: any): Song {
  const imgs: any[] = item.album?.images || [];
  const thumb =
    [...imgs].reverse().find((im: any) => (im.width ?? 0) >= 100)?.url ||
    imgs[imgs.length - 1]?.url ||
    '';
  return {
    id: item.id,
    title: item.name,
    artist: item.artists?.map((a: any) => a.name).join(', ') || 'Artist',
    thumbnail: thumb,
    duration: Math.round((item.duration_ms || 0) / 1000),
    source: 'spotify' as const,
    uri: item.uri,
  };
}

/**
 * Spotify popular content for a connected account: the region's Top 50
 * playlist, via the user's own token (existing scopes suffice for public
 * playlists). Returns null when Spotify is not connected — the caller
 * should show the connect card, not substitute another catalog.
 */
export async function fetchSpotifyTopTracks(): Promise<Song[] | null> {
  const token = await getValidSpotifyAccessToken();
  if (!token) return null;

  const headers = { Authorization: `Bearer ${token}` };

  const searchRes = await fetch(
    `https://api.spotify.com/v1/search?q=${encodeURIComponent('Top 50 India')}&type=playlist&limit=1`,
    { headers }
  );
  if (!searchRes.ok) throw new Error(`Spotify playlist search failed: ${searchRes.status}`);
  const searchData = await searchRes.json();
  const playlistId = searchData.playlists?.items?.[0]?.id;
  if (!playlistId) return [];

  const tracksRes = await fetch(
    `https://api.spotify.com/v1/playlists/${playlistId}/tracks?limit=15&market=IN`,
    { headers }
  );
  if (!tracksRes.ok) throw new Error(`Spotify playlist tracks failed: ${tracksRes.status}`);
  const tracksData = await tracksRes.json();
  const items: any[] = tracksData.items || [];
  return items
    .map((entry: any) => entry?.track)
    .filter((t: any) => t && t.id)
    .map(mapSpotifyTrack);
}
