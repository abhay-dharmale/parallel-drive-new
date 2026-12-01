import * as Location from 'expo-location';
import { RealtimeChannel } from '@supabase/supabase-js';
import { supabase } from './supabaseClient';

let locationSubscription: Location.LocationSubscription | null = null;
let lastPersistedAt = 0;
let isTrackingActive = false;

export interface RichCoords {
  latitude: number;
  longitude: number;
  heading?: number | null;
  speed?: number | null;
  accuracy?: number | null;
}

let currentLocationCallback: ((coords: RichCoords) => void) | null = null;

// Remembered so navigation mode can restart the watcher at a navigation-grade cadence
let activeTrackingArgs: {
  sessionId: string;
  userId: string;
  channel: RealtimeChannel;
} | null = null;
let navigationMode = false;

/**
 * Request foreground location permissions.
 * Returns true if granted.
 */
export async function requestLocationPermission(): Promise<boolean> {
  const { status } = await Location.requestForegroundPermissionsAsync();
  return status === 'granted';
}

/**
 * Start streaming location updates using watchPositionAsync (event-driven).
 * This is more accurate and battery-efficient than setInterval + getCurrentPositionAsync.
 *
 * - Upserts own row in session_locations (RLS-protected)
 * - Broadcasts raw coords on Realtime channel (partner calculates proximity locally)
 *
 * PRIVACY: raw coords are only ever stored in our own RLS row and broadcast over
 * an encrypted Supabase Realtime channel. Partner sees only distance/direction/ETA.
 */
export function startLocationTracking(
  sessionId: string,
  userId: string,
  channel: RealtimeChannel,
  onLocationUpdate?: (coords: RichCoords) => void
): void {
  if (!sessionId || !userId || !channel) {
    console.warn('[location] startLocationTracking skipped: missing sessionId, userId, or channel');
    return;
  }

  if (onLocationUpdate) {
    currentLocationCallback = onLocationUpdate;
  }
  activeTrackingArgs = { sessionId, userId, channel };

  stopLocationTracking(false); // clear any stale subscription but preserve callback
  isTrackingActive = true;

  // Start watching — High accuracy engages GPS provider for real driving & emulators.
  // During turn-by-turn navigation we switch to BestForNavigation at a 1s / 5m cadence:
  // at 50 km/h the standard 4s cadence moves ~55m between fixes, enough to overshoot a turn.
  Location.watchPositionAsync(
    navigationMode
      ? { accuracy: Location.Accuracy.BestForNavigation, timeInterval: 1000, distanceInterval: 5 }
      : { accuracy: Location.Accuracy.High, timeInterval: 4000, distanceInterval: 10 },
    async (location) => {
      if (!isTrackingActive) return;
      const { latitude, longitude, heading, speed, accuracy } = location.coords;
      const now = new Date().toISOString();

      if (currentLocationCallback) {
        try {
          // Heading/speed/accuracy used to be discarded here, which silently disabled
          // camera bearing, speed-adaptive maneuver thresholds and GPS-quality filtering
          // in every consumer. Pass them through.
          currentLocationCallback({
            latitude,
            longitude,
            heading: heading != null && heading >= 0 ? heading : null,
            speed: speed != null && speed >= 0 ? speed : null,
            accuracy: accuracy ?? null,
          });
        } catch (updateErr) {
          console.warn('[location] onLocationUpdate callback error:', updateErr);
        }
      }

      // Realtime is the hot path. Persist only every 15s; proximity updates still
      // travel every 4s (or after 10m) without paying a database write each time.
      const writes: Promise<unknown>[] = [];

      try {
        writes.push(
          channel.send({
            type: 'broadcast',
            event: 'location_update',
            payload: { userId, latitude, longitude, timestamp: Date.now() },
          })
        );
      } catch (sendErr) {
        console.warn('[location] broadcast send skipped:', sendErr);
      }

      if (Date.now() - lastPersistedAt >= 15_000) {
        lastPersistedAt = Date.now();
        writes.push(
          Promise.resolve(
            supabase.from('session_locations').upsert(
              { session_id: sessionId, user_id: userId, latitude, longitude, updated_at: now },
              { onConflict: 'session_id,user_id' }
            )
          )
        );
      }

      await Promise.allSettled(writes);
    }
  ).then((sub) => {
    if (!isTrackingActive) {
      // Stopped while promise was pending — clean up immediately
      sub.remove();
      return;
    }
    locationSubscription = sub;
  }).catch((err) => {
    console.warn('[location] watchPositionAsync failed:', (err as Error).message);
  });
}

/**
 * Switch the active watcher between normal drive cadence (4s / 10m, High accuracy)
 * and navigation cadence (1s / 5m, BestForNavigation). No-op if tracking isn't running.
 */
export function setNavigationMode(enabled: boolean): void {
  if (navigationMode === enabled) return;
  navigationMode = enabled;
  if (isTrackingActive && activeTrackingArgs) {
    const { sessionId, userId, channel } = activeTrackingArgs;
    startLocationTracking(sessionId, userId, channel);
  }
}

/**
 * Stop the location watcher.
 * Call on session end or component unmount.
 */
export function stopLocationTracking(clearCallback = true): void {
  isTrackingActive = false;
  lastPersistedAt = 0;
  if (clearCallback) {
    // Full stop only — the internal restart path (clearCallback=false) must preserve
    // navigation mode so setNavigationMode() can re-create the watcher with it applied.
    navigationMode = false;
    currentLocationCallback = null;
    activeTrackingArgs = null;
  }
  if (locationSubscription) {
    locationSubscription.remove();
    locationSubscription = null;
  }
}

/**
 * Get current location once (for initial dispatch to state).
 * Returns null if permissions are missing or location is unavailable.
 */
export async function getCurrentLocation(): Promise<{
  latitude: number;
  longitude: number;
} | null> {
  try {
    const loc = await Location.getCurrentPositionAsync({
      accuracy: Location.Accuracy.High,
    });
    return { latitude: loc.coords.latitude, longitude: loc.coords.longitude };
  } catch {
    return null;
  }
}
