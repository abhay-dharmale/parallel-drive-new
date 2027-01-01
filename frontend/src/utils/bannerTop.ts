/**
 * Where in-app banners start, in px from the top of the screen.
 * Full-screen navigation moves it below the turn card (0 = default).
 */
let top = 0;
const listeners = new Set<() => void>();

export function getBannerTop(): number {
  return top;
}

export function setBannerTop(next: number): void {
  const value = Math.max(0, Math.round(next));
  if (value === top) return;
  top = value;
  listeners.forEach((l) => l());
}

export function subscribeBannerTop(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
