// PR #41: selector store for AppState.
//
// The single-object AppStateContext re-rendered EVERY consumer on
// EVERY dispatch: GPS fix, partner fix, music position tick (2x/sec
// while playing) all re-rendered the 3.3k-line MusicTab and the
// 3.9k-line ActiveDriveScreen, including the offscreen tab. PR #40
// coalesced dispatches; the freeze persisted because the remaining
// dispatches still fan out to whole screens.
//
// This store mirrors the reducer state and lets components subscribe
// to a narrow slice via useSyncExternalStore (see useAppSelector in
// AppContext). A component re-renders only when its selected slice
// changes under its equality function.

export interface SelectorStore<T> {
  getState: () => T;
  setState: (next: T) => void;
  subscribe: (listener: () => void) => () => void;
  listenerCount: () => number;
}

export function createSelectorStore<T>(initial: T): SelectorStore<T> {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    getState: () => state,
    setState: (next: T) => {
      if (Object.is(state, next)) return;
      state = next;
      // Snapshot: a listener may unsubscribe during notification.
      for (const listener of Array.from(listeners)) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    listenerCount: () => listeners.size,
  };
}

/** Shallow equality for plain objects/arrays (one level, Object.is). */
export function shallowEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || a === null) return false;
  if (typeof b !== 'object' || b === null) return false;
  const aKeys = Object.keys(a as Record<string, unknown>);
  const bKeys = Object.keys(b as Record<string, unknown>);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (
      !Object.prototype.hasOwnProperty.call(b, key) ||
      !Object.is(
        (a as Record<string, unknown>)[key],
        (b as Record<string, unknown>)[key]
      )
    ) {
      return false;
    }
  }
  return true;
}

interface MusicSliceLike {
  positionMs: number;
  durationMs: number;
  [key: string]: unknown;
}

/**
 * Music-slice equality that ignores playback position/duration.
 * Position ticks arrive ~2x/sec while playing; only the scrubber
 * needs them. Everything else (song, play state, sync, invite)
 * still triggers a render the moment it changes.
 */
export function musicSliceEqual(
  a: MusicSliceLike,
  b: MusicSliceLike
): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || a === null) return false;
  if (typeof b !== 'object' || b === null) return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (key === 'positionMs' || key === 'durationMs') continue;
    if (!Object.prototype.hasOwnProperty.call(b, key) || !Object.is(a[key], b[key])) {
      return false;
    }
  }
  for (const key of bKeys) {
    if (key === 'positionMs' || key === 'durationMs') continue;
    if (!Object.prototype.hasOwnProperty.call(a, key)) return false;
  }
  return true;
}
