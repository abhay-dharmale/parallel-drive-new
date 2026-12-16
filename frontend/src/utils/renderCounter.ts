import { useRef } from 'react';

// PR #41: dev-only render counter so render churn can be verified on
// device (logcat / Metro console) instead of guessed. No-op in
// production builds: __DEV__ is false and the hook is a ref bump.
//
// Usage: useRenderCounter('MusicTab') at the top of a component.
// Logs every 10th render after the first, with elapsed time, so a
// 2x/sec tick leak is obvious within seconds.

declare const __DEV__: boolean;

const counts = new Map<string, number>();
const startedAt = Date.now();

export function useRenderCounter(name: string): void {
  const ref = useRef(0);
  ref.current += 1;
  if (typeof __DEV__ !== 'undefined' && __DEV__) {
    const total = (counts.get(name) ?? 0) + 1;
    counts.set(name, total);
    if (total === 1 || total % 10 === 0) {
      const secs = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      // eslint-disable-next-line no-console
      console.log(
        `[render-counter] ${name}: ${total} renders (${(total / secs).toFixed(2)}/s since app start)`
      );
    }
  }
}

export function renderCountsSnapshot(): Record<string, number> {
  return Object.fromEntries(counts);
}
