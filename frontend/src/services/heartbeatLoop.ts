/**
 * heartbeatLoop.ts — the drive's heartbeat schedule: one request at a
 * time, backoff on failure, and nothing from an old drive's request
 * may touch the current one.
 */
import { heartbeatWatchdogDue } from './syncRecovery';

interface HeartbeatResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export interface HeartbeatLoopDeps<T> {
  beat(): Promise<HeartbeatResponse>;
  /** This loop's drive is still the current one. */
  isCurrent(): boolean;
  delayMs(): number;
  onHealthy(): void;
  onFailure(): void;
  /** 404/410: the drive is gone. The loop has already stopped. */
  onGone(): void | Promise<void>;
  /** `live()` turns false when the answer must no longer be applied. */
  onAnswer(data: T, live: () => boolean): void | Promise<void>;
}

export interface HeartbeatLoop {
  start(firstDelayMs: number): void;
  /** Beat now. A request the OS froze is given up on (watchdog). */
  kick(): void;
  stop(): void;
}

export function createHeartbeatLoop<T extends { status: string }>(
  deps: HeartbeatLoopDeps<T>
): HeartbeatLoop {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let inFlightSince: number | null = null;

  const stop = () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const schedule = (delayMs: number) => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void run();
    }, delayMs);
  };

  const run = async () => {
    if (stopped || !deps.isCurrent()) {
      stop();
      return;
    }
    const now = Date.now();
    if (inFlightSince !== null && !heartbeatWatchdogDue(now, inFlightSince)) {
      schedule(deps.delayMs());
      return;
    }
    const mine = ++attempt;
    inFlightSince = now;
    const live = () => !stopped && mine === attempt && deps.isCurrent();
    try {
      const res = await deps.beat();
      if (!live()) return;
      if (!res.ok) {
        if (res.status === 404 || res.status === 410) {
          stop();
          await deps.onGone();
          return;
        }
        deps.onFailure();
        return;
      }
      // Parsed first: a login page answering 200 is not a heartbeat.
      const data = (await res.json()) as T | null;
      if (!live()) return;
      if (typeof data?.status !== 'string') throw new Error('Malformed heartbeat');
      deps.onHealthy();
      await deps.onAnswer(data, live);
    } catch {
      if (live()) deps.onFailure();
    } finally {
      if (mine === attempt) {
        inFlightSince = null;
        schedule(deps.delayMs());
      }
    }
  };

  return {
    start: schedule,
    kick: () => {
      if (timer) clearTimeout(timer);
      timer = null;
      void run();
    },
    stop,
  };
}
