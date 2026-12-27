/**
 * musicQueue.ts — what plays after this song.
 *
 * There is no shared queue: each car knows only the list its own driver
 * picked from. So a song ends for the whole group together, and only a
 * car driving alone moves on by itself.
 */

/** Next (1) or previous (-1) in the list, wrapping at both ends. */
export function skipTarget<T extends { id: string }>(
  list: readonly T[],
  currentId: string | undefined,
  direction: -1 | 1
): T | undefined {
  if (list.length === 0) return undefined;
  const at = list.findIndex((item) => item.id === currentId);
  return at < 0 ? list[0] : list[(at + direction + list.length) % list.length];
}

/** The song to start when one ends, if this car may decide alone. */
export function autoAdvanceTarget<T extends { id: string }>(input: {
  list: readonly T[];
  songId: string;
  othersConnected: boolean;
}): T | undefined {
  if (input.othersConnected) return undefined;
  const at = input.list.findIndex((item) => item.id === input.songId);
  return at < 0 ? undefined : input.list[at + 1];
}
