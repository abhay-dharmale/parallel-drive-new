import * as Location from 'expo-location';
import { RealtimeChannel } from '@supabase/supabase-js';
import { supabase } from './supabaseClient';

let locationSubscription: Location.LocationSubscription | null = null;
let lastPersistedAt = 0;
let isTrackingActive = false;
let currentLocationCallback: ((coords: { latitude: number; longitude: number }) => void) | null = null;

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
  onLocationUpdate?: (coords: { latitude: number; longitude: number }) => void
): void {
  if (!sessionId || !userId || !channel) {
    console.warn('[location] startLocationTracking skipped: missing sessionId, userId, or channel');
    return;
  }

  if (onLocationUpdate) {
    currentLocationCallback = onLocationUpdate;
  }

  stopLocationTracking(false); // clear any stale subscription but preserve callback
  isTrackingActive = true;

  // Start watching — High accuracy engages GPS provider for real driving & emulators
  Location.watchPositionAsync(
    {
      accuracy: Location.Accuracy.High,
      timeInterval: 4000,      // min 4 s between updates
      distanceInterval: 10,    // OR 10 m movement, whichever comes first
    },
    async (location) => {
      if (!isTrackingActive) return;
      const { latitude, longitude } = location.coords;
      const now = new Date().toISOString();

      if (currentLocationCallback) {
        try {
          currentLocationCallback({ latitude, longitude });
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
 * Stop the location watcher.
 * Call on session end or component unmount.
 */
export function stopLocationTracking(clearCallback = true): void {
  isTrackingActive = false;
  lastPersistedAt = 0;
  if (clearCallback) {
    currentLocationCallback = null;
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
