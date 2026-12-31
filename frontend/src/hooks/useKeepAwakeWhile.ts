import { useEffect } from 'react';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';

/** Keep the screen on while `active` (turn-by-turn guidance). */
export function useKeepAwakeWhile(active: boolean, tag: string): void {
  useEffect(() => {
    if (!active) return;
    const on = activateKeepAwakeAsync(tag).catch(() => {});
    return () => {
      // After the request, so a quick stop cannot be overtaken by it.
      void on.then(() => deactivateKeepAwake(tag)).catch(() => {});
    };
  }, [active, tag]);
}
