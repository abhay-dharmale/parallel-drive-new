/**
 * musicListUx.ts — pure list-UX logic for MusicTab (PR #37).
 *
 * Two behaviours live here so they are unit-testable without React
 * Native:
 *  1. Now-playing scroll targeting: given the measured card rect and
 *     the list viewport, decide the scroll offset that shows the
 *     WHOLE card (or null when it is already fully visible).
 *  2. Section shuffle: draw the next visible page from the fetched
 *     pool with no repeats until the pool is exhausted, then start a
 *     fresh cycle. Shuffle is purely local — it never fetches, so it
 *     cannot burn YouTube quota (PR #35 budget) or any network.
 */

/** Player badge: who this phone is playing with, honestly. */
export function musicSyncLabel(
  connectedNames: readonly string[],
  status: string,
  offline = false
): string {
  if (connectedNames.length === 0) return 'Solo Session';
  if (offline) return 'Offline — playing on this phone';
  const who = connectedNames.length === 1 ? connectedNames[0] : 'the group';
  if (status === 'synced') return `In sync with ${who}`;
  if (status === 'syncing') return `Syncing with ${who}...`;
  return status === 'error' ? 'Not in sync' : `Connected to ${who}`;
}

/** Null when the picker is unknown: no name is better than a wrong one. */
export function addedByLabel(
  addedByUserId: string | undefined,
  myUserId: string | undefined,
  others: ReadonlyArray<{ userId: string; displayName: string }>
): string | null {
  if (!addedByUserId) return null;
  if (addedByUserId === myUserId) return 'Added by You';
  const name = others.find((o) => o.userId === addedByUserId)?.displayName;
  return name ? `Added by ${name}` : null;
}

export interface NowPlayingScrollInput {
  /** Card top within the scroll content (onLayout y + content padding). */
  cardY: number;
  cardHeight: number;
  viewportHeight: number;
  contentHeight: number;
  currentOffset: number;
  /** Breathing room kept above the card after scrolling. */
  topMargin?: number;
  /** Breathing room required below the card to count as visible. */
  bottomMargin?: number;
}

/**
 * Offset that makes the whole now-playing card visible, or null when
 * it already is (never fight a user who can already see it).
 *
 * - Card fully inside the viewport (with margins): null.
 * - Card taller than the viewport: align its top (the whole card
 *   cannot fit; the top carries title/controls).
 * - Otherwise scroll the minimum amount that reveals the whole card,
 *   clamped to the scrollable range.
 */
export function nowPlayingScrollOffset(input: NowPlayingScrollInput): number | null {
  const topMargin = input.topMargin ?? 8;
  const bottomMargin = input.bottomMargin ?? 12;
  const { cardY, cardHeight, viewportHeight, contentHeight, currentOffset } = input;
  if (
    !Number.isFinite(cardY) ||
    !Number.isFinite(cardHeight) ||
    cardHeight <= 0 ||
    viewportHeight <= 0
  ) {
    return null;
  }
  const cardBottom = cardY + cardHeight;
  const viewTop = currentOffset;
  const viewBottom = currentOffset + viewportHeight;

  const fullyVisible = cardY >= viewTop && cardBottom + bottomMargin <= viewBottom;
  if (fullyVisible) return null;

  const maxOffset = Math.max(0, contentHeight - viewportHeight);
  let target: number;
  if (cardHeight + topMargin + bottomMargin >= viewportHeight) {
    // Taller than the viewport: top-align with margin.
    target = cardY - topMargin;
  } else if (cardY < viewTop + topMargin) {
    // Card is (partly) above the viewport: bring its top into view.
    target = cardY - topMargin;
  } else {
    // Card is below: scroll just enough that its bottom + margin fits.
    target = cardBottom + bottomMargin - viewportHeight;
  }
  target = Math.min(Math.max(0, target), maxOffset);
  // Sub-pixel / no-op moves only cause jitter.
  if (Math.abs(target - currentOffset) < 1) return null;
  return Math.round(target);
}

export interface ShufflePage<T> {
  page: T[];
  /** Ids shown in the current cycle, including this page. */
  seenIds: string[];
  /** True when this page started a fresh cycle (pool was exhausted). */
  cycleReset: boolean;
  /** Unseen items left in the pool after this page. */
  remainingUnseen: number;
}

export function songPoolKey(song: { id: string; source?: string }): string {
  return `${song.source || 'song'}_${song.id}`;
}

/** Dedupe a fetched pool by source+id, preserving first-seen order. */
export function dedupePool<T extends { id: string; source?: string }>(pool: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of pool) {
    const key = songPoolKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function shuffled<T>(items: T[], rng: () => number): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * Draw the next visible page from `pool`.
 *
 * - No repeats within a page, and no item repeats across pages until
 *   every pool item has been shown once (a cycle).
 * - When fewer unseen items remain than a full page, the page is
 *   completed from a reshuffled already-seen set (excluding items
 *   already in this page) and a new cycle starts — the visible set
 *   always changes and always stays full-size when the pool allows.
 * - `pinKey` (the playing track) is kept in the page when it belongs
 *   to the pool, so its row state stays visible across shuffles.
 * - Purely local: no fetch, no quota, works offline.
 */
export function nextShufflePage<T extends { id: string; source?: string }>(
  pool: T[],
  seenIds: readonly string[],
  pageSize: number,
  opts?: { rng?: () => number; pinKey?: string | null }
): ShufflePage<T> {
  const rng = opts?.rng ?? Math.random;
  const items = dedupePool(pool);
  if (items.length === 0 || pageSize <= 0) {
    return { page: [], seenIds: [], cycleReset: false, remainingUnseen: 0 };
  }
  const size = Math.min(pageSize, items.length);
  const seen = new Set(seenIds);
  const unseen = items.filter((item) => !seen.has(songPoolKey(item)));

  let cycleReset = false;
  let page: T[];
  let nextSeen: Set<string>;

  if (unseen.length >= size) {
    page = shuffled(unseen, rng).slice(0, size);
    nextSeen = new Set(seen);
    for (const item of page) nextSeen.add(songPoolKey(item));
  } else {
    // Pool exhausted (or nearly): take every unseen item, complete
    // the page from the seen set, and start a new cycle whose seen
    // set is exactly this page.
    cycleReset = seen.size > 0;
    const pageKeys = new Set<string>();
    page = [];
    for (const item of shuffled(unseen, rng)) {
      page.push(item);
      pageKeys.add(songPoolKey(item));
    }
    const refill = shuffled(
      items.filter((item) => !pageKeys.has(songPoolKey(item))),
      rng
    );
    for (const item of refill) {
      if (page.length >= size) break;
      page.push(item);
      pageKeys.add(songPoolKey(item));
    }
    nextSeen = pageKeys;
  }

  // Keep the playing track's row on screen across shuffles.
  const pinKey = opts?.pinKey;
  if (pinKey && !page.some((item) => songPoolKey(item) === pinKey)) {
    const pinned = items.find((item) => songPoolKey(item) === pinKey);
    if (pinned && page.length > 0) {
      const replaced = page[page.length - 1];
      page = [...page.slice(0, -1), pinned];
      nextSeen.delete(songPoolKey(replaced));
      nextSeen.add(pinKey);
    }
  }

  const remainingUnseen = items.filter(
    (item) => !nextSeen.has(songPoolKey(item))
  ).length;
  return {
    page,
    seenIds: [...nextSeen],
    cycleReset,
    remainingUnseen,
  };
}

/** First visible page for a freshly loaded pool (chart order kept). */
export function initialPage<T extends { id: string; source?: string }>(
  pool: T[],
  pageSize: number
): ShufflePage<T> {
  const items = dedupePool(pool);
  const page = items.slice(0, Math.max(0, pageSize));
  const seenIds = page.map(songPoolKey);
  return {
    page,
    seenIds,
    cycleReset: false,
    remainingUnseen: items.length - page.length,
  };
}
