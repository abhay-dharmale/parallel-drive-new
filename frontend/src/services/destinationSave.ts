/**
 * destinationSave.ts — one way to change the shared destination, used
 * by the drive screen and the start screen: show it, save it, and only
 * then tell the other drivers. Anything the server does not accept is
 * undone and never broadcast; phones used to drift apart when a
 * refused change was announced anyway.
 */
import type { SharedDestination } from '../utils/destinationSync';

export type SaveOutcome =
  | { kind: 'saved'; serverVersion: number | null }
  | { kind: 'refused'; message: string }
  | { kind: 'unreachable' };

type Fetcher = (
  path: string,
  init: { method: string; body: string; timeoutMs: number }
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const SAVE_TIMEOUT_MS = 8_000;

export async function saveDestination(
  fetcher: Fetcher,
  sessionId: string,
  destination: SharedDestination | null
): Promise<SaveOutcome> {
  let res: Awaited<ReturnType<Fetcher>>;
  try {
    res = await fetcher(`/api/sessions/${sessionId}/destination`, {
      method: 'POST',
      timeoutMs: SAVE_TIMEOUT_MS,
      body: JSON.stringify(
        destination
          ? {
              destinationName: destination.name,
              destinationLat: destination.lat,
              destinationLng: destination.lng,
            }
          : { clear: true }
      ),
    });
  } catch {
    return { kind: 'unreachable' };
  }
  const body = ((await res.json().catch(() => null)) ?? {}) as {
    destinationVersion?: unknown;
    retryAfterMs?: unknown;
    code?: unknown;
  };
  if (res.ok) {
    return {
      kind: 'saved',
      serverVersion: typeof body.destinationVersion === 'number' ? body.destinationVersion : null,
    };
  }
  return { kind: 'refused', message: refusalMessage(res.status, body) };
}

function refusalMessage(
  status: number,
  body: { retryAfterMs?: unknown; code?: unknown }
): string {
  if (status === 429) {
    if (body.code !== 'DESTINATION_COOLDOWN') return 'Too many changes at once. Try again in a minute.';
    const waitMs = typeof body.retryAfterMs === 'number' ? body.retryAfterMs : 8_000;
    return `Another driver just changed it. Try again in ${Math.max(1, Math.ceil(waitMs / 1000))}s.`;
  }
  if (status === 409) return 'The destination was just changed by someone else. Try again.';
  if (status === 400) return 'That place could not be used. Pick another one.';
  if (status === 403 || status === 404 || status === 410) {
    return 'This drive has ended, or you are no longer in it.';
  }
  return 'It could not be saved. Try again in a moment.';
}

export interface ChangeDestinationDeps {
  fetcher: Fetcher;
  sessionId: string | null | undefined;
  destination: SharedDestination | null;
  changeId: string;
  /**
   * Nobody else is in the drive yet: with no connection the choice is
   * kept (and sent again on reconnect) instead of taken away.
   */
  alone?: boolean;
  apply(): void;
  confirm(serverVersion: number | null): void;
  rollback(): void;
  broadcast(serverVersion: number | null): void;
  refused(message: string): void;
}

/** Resolves true when the change stands. */
export async function changeDestination(deps: ChangeDestinationDeps): Promise<boolean> {
  deps.apply();
  if (!deps.sessionId) return true;
  const outcome = await saveDestination(deps.fetcher, deps.sessionId, deps.destination);
  if (outcome.kind === 'saved' || (outcome.kind === 'unreachable' && deps.alone)) {
    const serverVersion = outcome.kind === 'saved' ? outcome.serverVersion : null;
    deps.confirm(serverVersion);
    deps.broadcast(serverVersion);
    return true;
  }
  deps.rollback();
  deps.refused(
    outcome.kind === 'refused'
      ? outcome.message
      : 'No connection, so nobody would see it. Try again when you are back online.'
  );
  return false;
}
