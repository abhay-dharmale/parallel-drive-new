/**
 * searchFallback.ts — rows shown on the Spotify tab when Spotify search
 * is unavailable. Each keeps its true source: a YouTube or Audius row
 * labelled "spotify" went out to the other cars under a wrong identity
 * and asked for Pro to play a free Audius song.
 */

import type { UnifiedTrack } from './types';
import { isValidYouTubeVideoId } from './validation';

export function cleanHtmlEntities(str: string): string {
  if (!str) return '';
  return str
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

const rows = (raw: unknown): any[] =>
  Array.isArray(raw) ? raw.filter((r) => r && typeof r === 'object') : [];

export function youtubeFallbackSongs(raw: unknown): UnifiedTrack[] {
  return rows(raw)
    .map((item) => ({ item, videoId: item.youtubeVideoId || item.id }))
    .filter(({ videoId }) => isValidYouTubeVideoId(videoId))
    .map(({ item, videoId }) => ({
      id: videoId,
      youtubeVideoId: videoId,
      title: cleanHtmlEntities(item.title || 'Unknown Track'),
      artist: cleanHtmlEntities(item.artist || 'Artist'),
      thumbnail: item.thumbnail || '',
      duration: item.duration || 0,
      source: 'youtube' as const,
    }));
}

/**
 * iTunes rows are names only: tapping one finds a playable copy by
 * title, artist and length. The 30 second preview is not the song.
 */
export function itunesFallbackSongs(raw: unknown): UnifiedTrack[] {
  return rows((raw as any)?.results)
    .filter((item) => item.trackId || item.collectionId)
    .map((item) => ({
      id: String(item.trackId || item.collectionId),
      title: item.trackName || item.collectionName || 'Track',
      artist: item.artistName || 'Artist',
      thumbnail: item.artworkUrl100 || '',
      duration: Math.round((item.trackTimeMillis || 0) / 1000),
      source: 'spotify' as const,
    }));
}

export function audiusFallbackSongs(raw: unknown): UnifiedTrack[] {
  return rows(raw)
    .filter((item) => item.id)
    .map((item) => ({ ...item, source: 'audius' as const, uri: undefined }));
}
