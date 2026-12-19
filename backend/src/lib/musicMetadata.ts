/**
 * musicMetadata.ts — server-side allowlist for partner-supplied song
 * metadata (pure, no imports; the URL filter is injected).
 *
 * Two defects shared one root cause, an unshaped `songMetadata`:
 * 1. Write: the body's songMetadata was persisted verbatim into
 *    session_music_state AND session_music_events. Any participant
 *    could store up to the 1MB body limit per write, 60 writes/min —
 *    unbounded DB growth on a size-capped database.
 * 2. Read: the reconnect snapshot projected only title/artist/
 *    artworkUrl/durationMs/streamUrl, dropping the track identity
 *    (id/source/youtubeVideoId/uri). The client's strict
 *    sanitizePartnerSong(s.songMetadata) requires `id`, so it always
 *    returned null and the reconnect music catch-up never ran.
 *
 * One shape fixes both: a bounded allowlist stored on write and
 * returned on read. The client still validates every field strictly
 * for its source (validation.ts); this layer only bounds and shapes.
 */

export const MAX_ID_LENGTH = 128;
export const MAX_TEXT_LENGTH = 200;
const MAX_DURATION_SECONDS = 24 * 60 * 60;
const SOURCES = new Set(['audius', 'youtube', 'spotify']);

export interface StoredSongMetadata {
  id?: string;
  source?: 'audius' | 'youtube' | 'spotify';
  title?: string;
  artist?: string;
  thumbnail?: string;
  duration?: number;
  durationMs?: number;
  uri?: string;
  youtubeVideoId?: string;
  artworkUrl?: string;
  audioUrl?: string;
  streamUrl?: string;
}

function boundedString(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  // Strip control characters; keep text otherwise as sent (the
  // client re-cleans display text before rendering).
  const clean = value.replace(/[\x00-\x1F\x7F]/g, '').trim();
  return clean.length > 0 ? clean.slice(0, max) : undefined;
}

function boundedNumber(value: unknown, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.min(value, max);
}

/**
 * Shape partner-supplied metadata into the stored allowlist. Unknown
 * keys are dropped; every string is bounded; URLs pass `safeUrl`.
 * Deterministic for a given input, so save_music_state's payload-hash
 * idempotency check stays stable across retries.
 */
export function sanitizeSongMetadata(
  raw: unknown,
  safeUrl: (value: unknown) => string | null
): StoredSongMetadata {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const m = raw as Record<string, unknown>;
  const out: StoredSongMetadata = {};

  const id = boundedString(m.id, MAX_ID_LENGTH);
  if (id) out.id = id;
  if (typeof m.source === 'string' && SOURCES.has(m.source)) {
    out.source = m.source as StoredSongMetadata['source'];
  }
  const title = boundedString(m.title, MAX_TEXT_LENGTH);
  if (title) out.title = title;
  const artist = boundedString(m.artist, MAX_TEXT_LENGTH);
  if (artist) out.artist = artist;
  const uri = boundedString(m.uri, MAX_ID_LENGTH);
  if (uri) out.uri = uri;
  const youtubeVideoId = boundedString(m.youtubeVideoId, 32);
  if (youtubeVideoId) out.youtubeVideoId = youtubeVideoId;

  const duration = boundedNumber(m.duration, MAX_DURATION_SECONDS);
  if (duration !== undefined) out.duration = duration;
  const durationMs = boundedNumber(m.durationMs, MAX_DURATION_SECONDS * 1000);
  if (durationMs !== undefined) out.durationMs = durationMs;

  for (const key of ['thumbnail', 'artworkUrl', 'audioUrl', 'streamUrl'] as const) {
    const url = safeUrl(m[key]);
    if (url) out[key] = url;
  }
  return out;
}

/**
 * Identity fields for the snapshot response: what the client's
 * sanitizePartnerSong needs to rebuild the track on reconnect.
 */
export function snapshotIdentity(
  metadata: Record<string, unknown>,
  songId: unknown,
  safeUrl: (value: unknown) => string | null
): Pick<StoredSongMetadata, 'id' | 'source' | 'thumbnail' | 'duration' | 'uri' | 'youtubeVideoId'> {
  const clean = sanitizeSongMetadata(metadata, safeUrl);
  const id = clean.id ?? boundedString(songId, MAX_ID_LENGTH);
  return {
    ...(id ? { id } : {}),
    ...(clean.source ? { source: clean.source } : {}),
    ...(clean.thumbnail ? { thumbnail: clean.thumbnail } : {}),
    ...(clean.duration !== undefined ? { duration: clean.duration } : {}),
    ...(clean.uri ? { uri: clean.uri } : {}),
    ...(clean.youtubeVideoId ? { youtubeVideoId: clean.youtubeVideoId } : {}),
  };
}

/** Validated scalar fields of a music-state write, or an error. */
export function parseMusicStateBody(body: unknown):
  | {
      ok: true;
      eventId: string;
      songId: string;
      positionMs: number;
      isPlaying: boolean;
      startAtServerMs: number | null;
      expectedRevision: number | null;
    }
  | { ok: false; error: string } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const eventId = boundedString(b.eventId, MAX_ID_LENGTH);
  const songId = boundedString(b.songId, MAX_ID_LENGTH);
  if (!eventId || !songId) return { ok: false, error: 'Missing required songId or eventId' };

  const rawPos = b.positionMs ?? 0;
  if (typeof rawPos !== 'number' || !Number.isFinite(rawPos)) {
    return { ok: false, error: 'positionMs must be a finite number' };
  }
  const positionMs = Math.min(Math.max(0, Math.round(rawPos)), MAX_DURATION_SECONDS * 1000);

  let startAtServerMs: number | null = null;
  if (b.startAtServerMs !== undefined && b.startAtServerMs !== null) {
    if (typeof b.startAtServerMs !== 'number' || !Number.isFinite(b.startAtServerMs)) {
      return { ok: false, error: 'startAtServerMs must be a finite number or null' };
    }
    startAtServerMs = Math.round(b.startAtServerMs);
  }

  const pickRevision = (v: unknown) =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null;
  const expectedRevision = pickRevision(b.expectedRevision) ?? pickRevision(b.revision);

  return {
    ok: true,
    eventId,
    songId,
    positionMs,
    isPlaying: b.isPlaying === true,
    startAtServerMs,
    expectedRevision,
  };
}
