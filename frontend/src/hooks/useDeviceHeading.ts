/**
 * useDeviceHeading — real facing direction for the puck arrow and
 * the meet arrow.
 *
 * Source: expo-location watchHeadingAsync — the OS fused
 * magnetometer+gyro compass (no new package; expo-location is
 * already installed). GPS course/speed come from the caller's
 * location fix; utils/heading decides which one wins (compass
 * standing/walking, course driving).
 *
 * Battery/perf: subscribes ONLY while `enabled` (drive screen
 * visible), unsubscribes on background/unmount, follows each turn
 * to its end (createHeadingFollower) and re-renders only on a >=2°
 * change (or source / calibration change) — a still phone costs no
 * renders and no timer.
 */
import { useEffect, useRef, useState } from 'react';
import * as Location from 'expo-location';
import {
  CompassSample,
  ResolvedHeading,
  angleDeltaDeg,
  compassHeadingDeg,
  createHeadingFollower,
  resolveHeading,
} from '../utils/heading';

export interface UseDeviceHeadingArgs {
  enabled: boolean;
  gpsCourseDeg: number | null | undefined;
  speedMps: number | null | undefined;
}

const RENDER_MIN_CHANGE_DEG = 2;

export function useDeviceHeading(args: UseDeviceHeadingArgs): ResolvedHeading {
  const [resolved, setResolved] = useState<ResolvedHeading>({
    headingDeg: null,
    source: 'none',
    needsCalibration: false,
  });
  const compassRef = useRef<CompassSample | null>(null);
  const smoothedRef = useRef<number | null>(null);
  const inputsRef = useRef(args);
  inputsRef.current = args;
  const publishedRef = useRef(resolved);

  const publish = () => {
    const input = inputsRef.current;
    const next = resolveHeading({
      compass: compassRef.current,
      smoothedCompassDeg: smoothedRef.current,
      gpsCourseDeg: input.gpsCourseDeg,
      speedMps: input.speedMps,
    });
    const prev = publishedRef.current;
    const changed =
      next.source !== prev.source ||
      next.needsCalibration !== prev.needsCalibration ||
      (next.headingDeg == null) !== (prev.headingDeg == null) ||
      (next.headingDeg != null &&
        prev.headingDeg != null &&
        Math.abs(angleDeltaDeg(prev.headingDeg, next.headingDeg)) >=
          RENDER_MIN_CHANGE_DEG);
    if (!changed) return;
    publishedRef.current = next;
    setResolved(next);
  };
  const publishRef = useRef(publish);
  publishRef.current = publish;

  // Speed/course changes can flip the winning source without any
  // compass sample (start driving, stop at a light).
  useEffect(() => {
    publishRef.current();
  }, [args.gpsCourseDeg, args.speedMps, args.enabled]);

  useEffect(() => {
    if (!args.enabled) {
      compassRef.current = null;
      smoothedRef.current = null;
      publishRef.current();
      return;
    }
    let cancelled = false;
    let sub: Location.LocationSubscription | null = null;
    const follower = createHeadingFollower((deg) => {
      smoothedRef.current = deg;
      publishRef.current();
    });
    Location.watchHeadingAsync((sample) => {
      if (cancelled) return;
      compassRef.current = sample;
      const { headingDeg } = compassHeadingDeg(sample);
      follower.push(headingDeg);
      if (headingDeg === null) {
        smoothedRef.current = null;
        publishRef.current();
      }
    })
      .then((s) => {
        if (cancelled) {
          s.remove();
          return;
        }
        sub = s;
      })
      .catch(() => {
        // No compass on this device / permission shape changed:
        // resolveHeading falls back to GPS course, arrow stays
        // honest. Never throw into the drive screen.
        compassRef.current = null;
        smoothedRef.current = null;
        publishRef.current();
      });
    return () => {
      cancelled = true;
      sub?.remove();
      follower.stop();
      compassRef.current = null;
      smoothedRef.current = null;
    };
  }, [args.enabled]);

  return resolved;
}
