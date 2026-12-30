/**
 * sessionGroup.ts — group-drive (up to 5 devices) API surface,
 * Phase 2 frontend. The backend half adds:
 *   POST /api/sessions/:id/leave          — leave, others continue
 *   POST /api/sessions/:id/join-lock      — host locks/unlocks joins
 *   POST /api/sessions/:id/code/rotate    — host mints a fresh code
 * (End-for-all stays the existing PATCH /end, host-only in group
 * drives — see sessionEnd.ts.)
 *
 * Every call is single-flight per session+action: a double-tap can
 * never fire two leaves/locks/rotates. Results are values, never
 * throws, so callers render honest copy instead of catching.
 */
import Constants from 'expo-constants';
import { authFetch } from './supabaseClient';
import { clearPendingLeave, isTerminalEndStatus } from './sessionStorage';

/**
 * Capability advertised on create/join. The backend gates group
 * (>2) sessions on it: an old app that cannot show the whole
 * roster must never silently share its exact location with members
 * it cannot see — it gets UPDATE_REQUIRED instead.
 */
export const GROUP_CAPABILITY = 'group_sessions_v1';

export function appVersion(): string {
  return Constants.expoConfig?.version ?? '0.0.0';
}

/** Fields every create/join body carries for the version gate. */
export function clientCapabilityFields(): {
  appVersion: string;
  clientCapabilities: string[];
} {
  return {
    appVersion: appVersion(),
    clientCapabilities: [GROUP_CAPABILITY],
  };
}

export interface GroupActionResult {
  ok: boolean;
  status: number;
  code?: string;
  error?: string;
}

const inFlight = new Map<string, Promise<GroupActionResult>>();

function singleFlight(
  key: string,
  run: () => Promise<GroupActionResult>
): Promise<GroupActionResult> {
  const existing = inFlight.get(key);
  if (existing) return existing;
  const promise = run().finally(() => {
    inFlight.delete(key);
  });
  inFlight.set(key, promise);
  return promise;
}

async function postJson(
  path: string,
  body?: Record<string, unknown>
): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await authFetch(path, {
    method: 'POST',
    ...(body ? { body: JSON.stringify(body) } : null),
  });
  const data = (await res.json().catch(() => ({}))) as Record<
    string,
    unknown
  >;
  return { status: res.status, data };
}

function toResult(
  status: number,
  data: Record<string, unknown>
): GroupActionResult {
  return {
    ok: status >= 200 && status < 300,
    status,
    code: typeof data.code === 'string' ? data.code : undefined,
    error: typeof data.error === 'string' ? data.error : undefined,
  };
}

/**
 * Leave the drive; everyone else continues. Resolves true once the
 * server has settled it (pending-leave marker cleared) — the same
 * terminal-status rule as end-drive, so a 403/404/410 (already out,
 * drive gone) never retries forever.
 */
export function sendSessionLeave(sessionId: string): Promise<boolean> {
  return singleFlight(`leave:${sessionId}`, async () => {
    try {
      const { status, data } = await postJson(
        `/api/sessions/${encodeURIComponent(sessionId)}/leave`
      );
      if (!isTerminalEndStatus(status)) return toResult(status, data);
      await clearPendingLeave(sessionId);
      return { ok: true, status };
    } catch {
      return { ok: false, status: 0 };
    }
  }).then((r) => r.ok);
}

/** Host only: lock or unlock further joins with the current code. */
export function setCodeLocked(
  sessionId: string,
  locked: boolean
): Promise<GroupActionResult & { locked?: boolean }> {
  return singleFlight(`code-lock:${sessionId}`, async () => {
    try {
      const { status, data } = await postJson(
        `/api/sessions/${encodeURIComponent(sessionId)}/join-lock`,
        { locked }
      );
      const result = toResult(status, data);
      return {
        ...result,
        locked:
          typeof data.joinsLocked === 'boolean'
            ? data.joinsLocked
            : typeof data.locked === 'boolean'
              ? data.locked
              : undefined,
      };
    } catch {
      return { ok: false, status: 0 };
    }
  });
}

export type DriveDecision = 'keep_6h' | 'end_1h' | 'end_2h';

export interface DriveLifecycle {
  leaseExpiresAt?: string;
  maxExpiresAt?: string;
  scheduledEndAt: string | null;
  checkinId?: string;
}

/** Host only: extend the drive or schedule its end. */
export function sendDriveDecision(
  sessionId: string,
  action: DriveDecision
): Promise<GroupActionResult & { ended?: boolean; lifecycle?: DriveLifecycle }> {
  return singleFlight(`decision:${sessionId}`, async () => {
    try {
      const { status, data } = await postJson(
        `/api/sessions/${encodeURIComponent(sessionId)}/decision`,
        { action }
      );
      const result = toResult(status, data);
      const text = (value: unknown) =>
        typeof value === 'string' ? value : undefined;
      if (data.status === 'ended') return { ...result, ok: false, ended: true };
      if (!result.ok) return result;
      return {
        ...result,
        lifecycle: {
          leaseExpiresAt: text(data.leaseExpiresAt),
          maxExpiresAt: text(data.maxExpiresAt),
          scheduledEndAt: text(data.scheduledEndAt) ?? null,
          checkinId: text(data.checkinId),
        },
      };
    } catch {
      return { ok: false, status: 0 };
    }
  });
}

/** Host only: replace the join code; the old code stops working. */
export function rotateSessionCode(
  sessionId: string
): Promise<GroupActionResult & { codeValue?: string }> {
  return singleFlight(`code-rotate:${sessionId}`, async () => {
    try {
      const { status, data } = await postJson(
        `/api/sessions/${encodeURIComponent(sessionId)}/code/rotate`
      );
      const result = toResult(status, data);
      const codeValue =
        typeof data.code === 'string' && data.code.length === 6
          ? data.code
          : undefined;
      return {
        ...result,
        // On success `code` IS the new join code, not an error code.
        code: result.ok ? undefined : result.code,
        codeValue,
      };
    } catch {
      return { ok: false, status: 0 };
    }
  });
}
