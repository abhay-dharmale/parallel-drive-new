/**
 * Android stops every JS timer while the app is minimised; they ran
 * only when a GPS update happened to wake the app, so "Play" in the
 * notification took 2-7 s instead of under one (live test 2027-01-01).
 * Timers keep running while a headless task is open, so one is held
 * open for as long as minimised music needs exact timing.
 */
import { AppRegistry, NativeModules, Platform } from 'react-native';

const TASK = 'ParallelDriveTimers';
/** A paused song keeps its quick Play button this long, then rests. */
export const PAUSED_HOLD_MS = 10 * 60_000;

let release: (() => void) | null = null;
let held = false;

if (Platform.OS === 'android') {
  AppRegistry.registerHeadlessTask(TASK, () => () =>
    new Promise<void>((resolve) => {
      // Let go before the task had even begun.
      if (!held) resolve();
      else release = resolve;
    })
  );
}

export function needsBackgroundTimers(s: {
  inDrive: boolean;
  hasSong: boolean;
  playing: boolean;
  /** An invite or a shared start is pending. */
  waiting: boolean;
  pausedForMs: number;
}): boolean {
  if (!s.inDrive) return false;
  return s.waiting || (s.hasSong && (s.playing || s.pausedForMs < PAUSED_HOLD_MS));
}

export function holdBackgroundTimers(on: boolean): void {
  const native = NativeModules.TimerKeepAliveModule;
  if (Platform.OS !== 'android' || !native?.start || on === held) return;
  held = on;
  if (on) {
    native.start(TASK);
  } else {
    release?.();
    release = null;
  }
}
