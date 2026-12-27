/**
 * authBootstrap.ts — resolves "who am I" at app start and keeps the
 * app's user in step with the auth client (pure, no imports).
 *
 * The user id is the drive membership and the Pro purchase, so the
 * start-up path follows the same policy as authIdentity.ts: a slow
 * keystore, an offline token refresh or a null auth event is a reason
 * to retry, never a reason to mint a new user. Only an empty store or
 * a rejected refresh token does that.
 */

export type IdentityResolution =
  | { kind: 'user'; userId: string }
  | { kind: 'no_session' }
  | { kind: 'identity_lost' }
  | { kind: 'transient' };

export interface AuthBootstrapDeps {
  resolveIdentity(): Promise<IdentityResolution>;
  /** Single-flight mint; null when it could not complete right now. */
  mintIdentity(clearExisting: boolean): Promise<string | null>;
  onAuthChange(cb: (event: string, userId: string | null) => void): () => void;
  onUser(userId: string): void;
  /** Called once when the quick retries are spent (retrying continues). */
  onUnavailable(): void;
  /** Quick retry delays; the last one repeats until identity resolves. */
  retryDelaysMs?: readonly number[];
}

export const AUTH_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const;

export function startAuthBootstrap(deps: AuthBootstrapDeps): () => void {
  const delays = deps.retryDelaysMs ?? AUTH_RETRY_DELAYS_MS;
  let stopped = false;
  let running = false;
  let rerun = false;
  let currentUserId: string | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let wakeRetry: (() => void) | null = null;

  const emit = (userId: string) => {
    if (stopped || userId === currentUserId) return;
    currentUserId = userId;
    deps.onUser(userId);
  };

  const resolveOnce = async (): Promise<boolean> => {
    try {
      const resolution = await deps.resolveIdentity();
      if (stopped) return true;
      if (resolution.kind === 'user') {
        emit(resolution.userId);
        return true;
      }
      if (resolution.kind === 'transient') return false;
      const minted = await deps.mintIdentity(resolution.kind === 'identity_lost');
      if (minted) emit(minted);
      return !!minted;
    } catch {
      return false;
    }
  };

  const run = async () => {
    if (running) {
      rerun = true;
      return;
    }
    running = true;
    let attempt = 0;
    do {
      rerun = false;
      while (!stopped && !(await resolveOnce())) {
        if (attempt === delays.length - 1 && currentUserId === null) deps.onUnavailable();
        const delay = delays[Math.min(attempt, delays.length - 1)];
        attempt += 1;
        await new Promise<void>((resolve) => {
          wakeRetry = resolve;
          retryTimer = setTimeout(resolve, delay);
        });
      }
    } while (rerun && !stopped);
    running = false;
  };

  const unsubscribe = deps.onAuthChange((_event, userId) => {
    if (stopped) return;
    if (userId) {
      emit(userId);
      return;
    }
    // A null session is a hint, not proof: it also arrives when the
    // initial read failed offline. Re-resolve outside the callback
    // (the auth client holds its lock while notifying).
    setTimeout(() => {
      if (!stopped) void run();
    }, 0);
  });

  void run();

  return () => {
    stopped = true;
    if (retryTimer) clearTimeout(retryTimer);
    wakeRetry?.();
    unsubscribe();
  };
}
