/**
 * validation.ts — partner-supplied music identifiers are untrusted input.
 *
 * Audit R2-1: a partner's `youtubeVideoId` flowed unvalidated into
 * react-native-youtube-iframe, which interpolates the initial videoId
 * single-quoted into inline script — a crafted ID was JavaScript
 * injection into the victim's player WebView. The same sink class
 * covers the Spotify URI (Connect control, R2-2), the Audius track id
 * (stream URL construction) and the thumbnail URL (auto-fetched image
 * beacon, R2-7 / F5 family).
 *
 * Everything a partner sends is therefore validated/sanitised here
 * before it is stored in state, rendered, or handed to a provider.
 * Providers re-validate at their own boundary (defence in depth: local
 * selections and restored state take other paths into the same sinks).
 */

export const YOUTUBE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
export const SPOTIFY_TRACK_ID_RE = /^[A-Za-z0-9]{22}$/;
export const SPOTIFY_TRACK_URI_RE = /^spotify:track:[A-Za-z0-9]{22}$/;
// Matches the backend /api/music/play/:trackId contract.
export const AUDIUS_TRACK_ID_RE = /^[A-Za-z0-9_-]{3,64}$/;

export function isValidYouTubeVideoId(value: unknown): value is string {
  return typeof value === 'string' && YOUTUBE_VIDEO_ID_RE.test(value);
}

export function isValidSpotifyTrackUri(value: unknown): value is string {
  return typeof value === 'string' && SPOTIFY_TRACK_URI_RE.test(value);
}

export function spotifyTrackUriFromId(id: unknown): string | undefined {
  return typeof id === 'string' && SPOTIFY_TRACK_ID_RE.test(id)
    ? `spotify:track:${id}`
    : undefined;
}

export function isValidAudiusTrackId(value: unknown): value is string {
  return typeof value === 'string' && AUDIUS_TRACK_ID_RE.test(value);
}

// Artwork hosts the app legitimately renders: YouTube thumbnails,
// Spotify album art, Audius artwork, iTunes artwork (MusicTab search
// enrichment). Anything else a partner supplies is stripped rather
// than fetched — an arbitrary https image URL is an IP/timing beacon
// on the receiving phone (R2-7).
const THUMBNAIL_HOSTS = new Set(['i.ytimg.com', 'i.scdn.co']);
const THUMBNAIL_HOST_SUFFIXES = ['.audius.co', '.mzstatic.com'];

export function sanitizeThumbnailUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2048) return '';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return '';
  }
  if (url.protocol !== 'https:' || url.username || url.password) return '';
  const host = url.hostname.toLowerCase();
  if (THUMBNAIL_HOSTS.has(host)) return url.href;
  if (THUMBNAIL_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return url.href;
  }
  return '';
}

export interface SanitizableSong {
  id: string;
  title: string;
  artist: string;
  thumbnail: string;
  duration: number;
  audioUrl?: string;
  source?: 'audius' | 'spotify' | 'youtube';
  uri?: string;
  youtubeVideoId?: string;
}

const MAX_TEXT_LEN = 200;

function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.slice(0, MAX_TEXT_LEN) : '';
}

/**
 * Validate a partner-supplied song (music_invite, late-join snapshot).
 * Returns a clean copy, or null when the track identity itself is
 * malformed for its source — the invite is then rejected outright
 * rather than partially trusted. Partner audioUrl is always dropped
 * (audit F5: URLs are resolved canonically on this device).
 */
export function sanitizePartnerSong(raw: unknown): SanitizableSong | null {
  if (!raw || typeof raw !== 'object') return null;
  const song = raw as Record<string, unknown>;
  const id = typeof song.id === 'string' ? song.id : '';
  if (!id) return null;

  const source =
    song.source === 'youtube' || song.source === 'spotify' || song.source === 'audius'
      ? song.source
      : undefined;

  const clean: SanitizableSong = {
    id,
    title: cleanText(song.title),
    artist: cleanText(song.artist),
    thumbnail: sanitizeThumbnailUrl(song.thumbnail),
    duration:
      typeof song.duration === 'number' && Number.isFinite(song.duration) && song.duration >= 0
        ? Math.min(song.duration, 24 * 60 * 60)
        : 0,
    source,
  };

  if (source === 'youtube') {
    // The videoId is the WebView sink (R2-1); it may arrive as
    // youtubeVideoId or ride in song.id. Both must be strict IDs.
    const videoId = isValidYouTubeVideoId(song.youtubeVideoId)
      ? song.youtubeVideoId
      : isValidYouTubeVideoId(id)
        ? id
        : null;
    if (!videoId) return null;
    clean.youtubeVideoId = videoId;
  } else if (source === 'spotify') {
    // A supplied URI must be a strict track URI (R2-2); otherwise
    // derive one from a strict track id, or carry none (the
    // cross-matched stream path needs no URI).
    if (song.uri !== undefined && song.uri !== null && song.uri !== '') {
      if (!isValidSpotifyTrackUri(song.uri)) return null;
      clean.uri = song.uri;
    } else {
      clean.uri = spotifyTrackUriFromId(id);
    }
    // Spotify picks cross-match to YouTube on this device; a
    // youtubeVideoId riding along is still a WebView sink.
    if (song.youtubeVideoId !== undefined && song.youtubeVideoId !== null && song.youtubeVideoId !== '') {
      if (!isValidYouTubeVideoId(song.youtubeVideoId)) return null;
      clean.youtubeVideoId = song.youtubeVideoId;
    }
  } else {
    // Audius (or source-less legacy): the id builds the canonical
    // stream URL, so it must match the backend track-id contract.
    if (!isValidAudiusTrackId(id)) return null;
    if (song.youtubeVideoId !== undefined && song.youtubeVideoId !== null && song.youtubeVideoId !== '') {
      if (!isValidYouTubeVideoId(song.youtubeVideoId)) return null;
      clean.youtubeVideoId = song.youtubeVideoId;
    }
    if (song.uri !== undefined && song.uri !== null && song.uri !== '') {
      if (!isValidSpotifyTrackUri(song.uri)) return null;
      clean.uri = song.uri;
    }
  }

  return clean;
}

/**
 * Validate a partner-supplied vibe / quick message (vibe_sent,
 * quick_message). The handlers destructured the payload with a type
 * cast only: a non-string `message` (object/array) reached <Text> and
 * crashed the receiver's render tree; a non-string truthy text made
 * categorizeVibe's toLowerCase throw inside the channel callback; and
 * nothing bounded length (the send UI caps notes at 80 chars, the
 * backend caps names at 30). Returns a clean copy or null.
 */
export function sanitizePartnerVibe(
  raw: unknown,
  emojiKey: 'vibeEmoji' | 'emoji'
): { emoji: string; message: string; userName: string } | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Record<string, unknown>;
  const clean = (v: unknown, max: number) =>
    typeof v === 'string' ? v.replace(/[\x00-\x1F\x7F]/g, ' ').trim().slice(0, max) : '';
  const emoji = clean(p[emojiKey], 16);
  const message = clean(p.message, 120);
  if (!emoji && !message) return null;
  return { emoji, message, userName: clean(p.userName, 30) || 'Driver' };
}
