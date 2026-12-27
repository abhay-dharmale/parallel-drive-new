/**
 * recordingMatch.ts — is a search hit the same recording as the song?
 *
 * Search ranks by popularity, so the first hit is often a cover, a
 * live cut, a remix or a sped-up edit. Playing that in one car while
 * the other plays the original can never stay in sync.
 */

export interface RecordingInfo {
  title?: string;
  artist?: string;
  /** Seconds; 0 or missing means unknown. */
  duration?: number;
}

export type MatchStrength = 'verified' | 'title-only' | null;

const VERSIONS: Array<[string, RegExp]> = [
  ['live', /\blive (at|in|from|on|version|session|performance)\b|[([][^)\]]*\blive\b|[-–|]\s*live\s*($|[([|])/i],
  ['remix', /\b(remix|rmx|bootleg|mash-?up|club mix)\b/i],
  ['cover', /\b(cover|covered|tribute)\b/i],
  ['karaoke', /\b(karaoke|instrumental|backing track|minus one)\b/i],
  ['sped up', /\b(sped[\s-]?up|speed[\s-]?up|nightcore)\b/i],
  ['slowed', /\b(slowed|daycore|reverb|8d)\b/i],
  ['acoustic', /\b(acoustic|unplugged)\b/i],
  ['lofi', /\blo-?fi\b/i],
  ['reprise', /\breprise\b/i],
  ['female version', /\bfemale version\b/i],
  ['teaser', /\b(teaser|trailer|reaction|tutorial)\b/i],
];

/** Words naming a different version ("live", "remix"), in fixed order. */
export function versionWords(title: string | undefined): string[] {
  return VERSIONS.filter(([, re]) => re.test(title || '')).map(([name]) => name);
}

const NOISE = new Set([
  'official', 'video', 'audio', 'lyric', 'lyrics', 'lyrical', 'full', 'song', 'hd', 'hq', '4k',
  'music', 'remaster', 'remastered', 'version', 'mono', 'stereo', 'original', 'mix', 'feat', 'ft',
  ...VERSIONS.flatMap(([name]) => name.split(' ')),
]);

const words = (s: string | undefined): string[] =>
  (s || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
const compact = (s: string | undefined): string => words(s).join('');

const artistNames = (artist: string | undefined): string[] =>
  (artist || '')
    .split(/[,&]|\bfeat\.?|\bft\.?/i)
    .map((name) => compact(name.replace(/vevo$|- topic$/i, '')))
    .filter((name) => name.length >= 2);

/** The parts of a title that name the song, without artist or noise. */
function titleParts(song: RecordingInfo): string[][] {
  const bare = (song.title || '').replace(/\([^)]*\)|\[[^\]]*\]/g, ' ');
  const artist = compact(song.artist);
  const parts = (bare.trim() ? bare : song.title || '')
    .split(/\s[-–|]\s/)
    .slice(0, 2)
    .filter((part, i) => i === 0 || !/^\s*from\b/i.test(part));
  const named = parts.filter((part) => !compact(part) || !artist.includes(compact(part)));
  return (named.length > 0 ? named : parts)
    .map((part) => {
      const all = words(part);
      const useful = all.filter((w) => !NOISE.has(w) && !/^(19|20)\d\d$/.test(w));
      return useful.length > 0 ? useful : part === parts[0] ? all : [];
    })
    .filter((part) => part.length > 0);
}

export function matchRecording(
  song: RecordingInfo,
  hit: RecordingInfo,
  opts: { windowSecs: number }
): MatchStrength {
  if (versionWords(song.title).join() !== versionWords(hit.title).join()) return null;
  const gap =
    (song.duration || 0) > 0 && (hit.duration || 0) > 0
      ? Math.abs((song.duration || 0) - (hit.duration || 0))
      : null;
  if (gap !== null && gap > opts.windowSecs) return null;

  const hitText = compact(`${hit.title || ''} ${hit.artist || ''}`);
  const songText = compact(`${song.title || ''} ${song.artist || ''}`);
  const artistOk =
    artistNames(song.artist).some((name) => hitText.includes(name)) ||
    artistNames(hit.artist).some((name) => songText.includes(name));

  const hitWords = new Set(words(`${hit.title || ''} ${hit.artist || ''}`));
  const parts = titleParts(song);
  const titleOk =
    parts.length > 0 &&
    parts.every((part) => {
      const found = part.filter((w) => hitWords.has(w)).length;
      return found / part.length >= 0.75;
    });
  if (!titleOk) {
    // The same title in another script (केसरिया / Kesariya) cannot be
    // compared; the artist plus a near-equal length can.
    const latin = (s: string | undefined) => /\p{Script=Latin}/u.test(s || '');
    const otherScript = !!hit.title && latin(song.title) !== latin(hit.title);
    return otherScript && artistOk && gap !== null && gap <= 5 ? 'verified' : null;
  }
  return artistOk ? 'verified' : 'title-only';
}
