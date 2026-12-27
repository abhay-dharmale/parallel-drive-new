/**
 * receiverTrack.ts — this phone's playable copy of a song another car
 * chose. Used for invites and for the snapshot after a reconnect.
 * Partner-supplied stream URLs are never used (audit F5).
 */

import { CrossMatchSearchers, resolveCrossMatch } from './crossMatch';
import type { SanitizableSong } from './validation';
import type { UnifiedTrack } from './types';

export async function resolveReceiverTrack(
  song: SanitizableSong,
  searchers: CrossMatchSearchers
): Promise<UnifiedTrack> {
  let audioUrl: string | undefined;
  let youtubeVideoId = song.youtubeVideoId;
  if (song.source === 'audius' || !song.source) {
    audioUrl = `https://api.audius.co/v1/tracks/${encodeURIComponent(song.id)}/stream?app_name=ParallelDrive`;
  } else if (song.source === 'spotify' && !youtubeVideoId) {
    // No match leaves Spotify Connect, with the validated URI.
    const match = await resolveCrossMatch(song.title || '', song.artist || '', searchers, {
      durationSec: song.duration,
    }).catch(() => null);
    if (match?.kind === 'audius') audioUrl = match.audioUrl;
    else if (match?.kind === 'youtube') youtubeVideoId = match.youtubeVideoId;
  }
  return {
    id: song.id,
    source: song.source || 'audius',
    title: song.title || '',
    artist: song.artist || '',
    thumbnail: song.thumbnail || '',
    duration: song.duration || 0,
    audioUrl,
    uri: song.uri,
    youtubeVideoId,
  };
}
