// Single source of truth for vibe emoji ↔ label. StatusSheet,
// VibeBar and VibeOverlay all read from here so a tile can never
// send an emoji the partner's overlay cannot name (PR #45: the
// sheet sent 🍴/🌙, the overlay only knew 🍔 and had no 🌙 case,
// so both popped up as the generic "Vibe").

export const VIBE_EMOJI = {
  jamming: '🎶',
  lowFuel: '⛽',
  pitStop: '🛑',
  coffee: '☕',
  foodStop: '🍴',
  needBreak: '🌙',
  wave: '👋',
  heart: '❤️',
  laugh: '😂',
  break: '🚻',
  almostThere: '🏁',
  meetHere: '📍',
  headsUp: '⚠️',
  slowDown: '✋',
} as const;

export type VibeId = keyof typeof VIBE_EMOJI;

/** Canonical popup label per vibe id. */
export const VIBE_LABELS: Record<VibeId, string> = {
  jamming: 'Jamming',
  lowFuel: 'Low Fuel',
  pitStop: 'Pit Stop',
  coffee: 'Coffee Break',
  foodStop: 'Food Stop',
  needBreak: 'Need Break',
  wave: 'Wave',
  heart: 'Love it',
  laugh: 'Laughing',
  break: 'Break',
  almostThere: 'Almost There',
  meetHere: 'Meet Here',
  headsUp: 'Heads Up',
  slowDown: 'Slow Down',
};

/**
 * Emoji → label for every emoji any surface can send, plus legacy
 * aliases older builds may still broadcast (🍔 was VibeBar's food
 * stop before the shared map; 👋 was labelled Hello there).
 */
export const VIBE_NAME_BY_EMOJI: Record<string, string> = {
  ...Object.fromEntries(
    (Object.keys(VIBE_EMOJI) as VibeId[]).map((id) => [
      VIBE_EMOJI[id],
      VIBE_LABELS[id],
    ])
  ),
  '🍔': VIBE_LABELS.foodStop,
};

export function getVibeName(emoji?: string): string {
  if (!emoji) return 'Vibe';
  return VIBE_NAME_BY_EMOJI[emoji] ?? 'Vibe';
}

/** Sound cue family (soundService picks the bundled WAV per family). */
export type VibeSoundCategory =
  | 'jamming'
  | 'fuel'
  | 'stop'
  | 'coffee'
  | 'food'
  | 'friendly'
  | 'general';

/**
 * Sound family per vibe id. Exhaustive on purpose: a new vibe fails
 * the type check until it is given a sound, instead of silently
 * falling back to 'general' on the partner's phone (post-PR #45: the
 * shared map sent 🍴/🌙 but soundService only knew 🍔/🚻).
 */
export const VIBE_SOUND_CATEGORY: Record<VibeId, VibeSoundCategory> = {
  jamming: 'jamming',
  lowFuel: 'fuel',
  headsUp: 'fuel',
  pitStop: 'stop',
  almostThere: 'stop',
  meetHere: 'stop',
  slowDown: 'stop',
  coffee: 'coffee',
  foodStop: 'food',
  // Both break vibes share the calm break chime.
  needBreak: 'food',
  break: 'food',
  wave: 'friendly',
  heart: 'friendly',
  laugh: 'friendly',
};

/**
 * Emoji → sound family for every emoji any surface can send, plus
 * legacy emoji older builds and quick messages may still broadcast.
 */
export const VIBE_SOUND_BY_EMOJI: Record<string, VibeSoundCategory> = {
  ...Object.fromEntries(
    (Object.keys(VIBE_EMOJI) as VibeId[]).map((id) => [
      VIBE_EMOJI[id],
      VIBE_SOUND_CATEGORY[id],
    ])
  ),
  '🍔': 'food',
  '⚡': 'jamming',
  '🔥': 'jamming',
  '🚨': 'fuel',
  '👍': 'friendly',
};

/** A typed note too long to sit beside its sender's name. */
export function isLongNote(type: 'vibe' | 'message', message?: string): boolean {
  return type === 'message' && (message ?? '').trim().length > 20;
}

/** How long the bubble stays: a long note needs reading time. */
export function vibeDisplayMs(longNote: boolean): number {
  return longNote ? 7000 : 3500;
}
