import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createTapGuard, TapGuard } from '../utils/tapGuard';

/**
 * useTapGuard — React wrapper over the shared tap guard (PR-4).
 *
 * `tryAcquire`/`release` mirror the pure guard and additionally
 * track busy keys in state so controls can render their disabled
 * visual while in-flight or cooling down. Busy state changes only
 * on acquire/release/expiry — never on a tick — so a guarded screen
 * pays at most two extra renders per tap.
 */
export interface UseTapGuard {
  guard: TapGuard;
  /** Acquire `key`; with `cooldownMs` it auto-releases after the window. */
  tryAcquire(key: string, cooldownMs?: number): boolean;
  release(key: string): void;
  /** Run async work under the guard; duplicate taps return undefined. */
  run<T>(key: string, work: () => Promise<T>): Promise<T | undefined>;
  /** Busy state for disabled visuals (render-time read). */
  isBusy(key: string): boolean;
  /** Drop one key (or all), clearing its busy visual too. */
  reset(key?: string): void;
}

export function useTapGuard(): UseTapGuard {
  const guardRef = useRef<TapGuard | null>(null);
  if (guardRef.current === null) guardRef.current = createTapGuard();
  const guard = guardRef.current;

  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(new Set());
  const timersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  const setBusy = useCallback((key: string, busy: boolean) => {
    setBusyKeys((prev) => {
      if (prev.has(key) === busy) return prev;
      const next = new Set(prev);
      if (busy) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  const release = useCallback(
    (key: string) => {
      const timer = timersRef.current.get(key);
      if (timer) {
        clearTimeout(timer);
        timersRef.current.delete(key);
      }
      guard.release(key);
      setBusy(key, false);
    },
    [guard, setBusy]
  );

  const tryAcquire = useCallback(
    (key: string, cooldownMs = 0): boolean => {
      if (!guard.tryAcquire(key, Date.now(), cooldownMs)) return false;
      setBusy(key, true);
      if (cooldownMs > 0) {
        const timer = setTimeout(() => {
          timersRef.current.delete(key);
          setBusy(key, false);
        }, cooldownMs);
        timersRef.current.set(key, timer);
      }
      return true;
    },
    [guard, setBusy]
  );

  const run = useCallback(
    async <T,>(key: string, work: () => Promise<T>): Promise<T | undefined> => {
      if (!tryAcquire(key)) return undefined;
      try {
        return await work();
      } finally {
        release(key);
      }
    },
    [tryAcquire, release]
  );

  const isBusy = useCallback((key: string) => busyKeys.has(key), [busyKeys]);

  const reset = useCallback(
    (key?: string) => {
      if (key !== undefined) {
        release(key);
        return;
      }
      timersRef.current.forEach((timer) => clearTimeout(timer));
      timersRef.current.clear();
      guard.reset();
      setBusyKeys(new Set());
    },
    [guard, release]
  );

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      timers.forEach((timer) => clearTimeout(timer));
      timers.clear();
    };
  }, []);

  return useMemo(
    () => ({ guard, tryAcquire, release, run, isBusy, reset }),
    [guard, tryAcquire, release, run, isBusy, reset]
  );
}
