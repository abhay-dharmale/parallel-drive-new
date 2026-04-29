import * as Location from 'expo-location';
import { RealtimeChannel } from '@supabase/supabase-js';
import { supabase } from './supabaseClient';

let locationSubscription: Location.LocationSubscription | null = null;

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
  channel: RealtimeChannel
): void {
  if (locationSubscription) stopLocationTracking(); // clear any stale subscription

  // Start watching — Balanced accuracy = ±30m, uses cell/wifi for battery savings
  Location.watchPositionAsync(
    {
      accuracy: Location.Accuracy.Balanced,
      timeInterval: 5000,      // min 5 s between updates
      distanceInterval: 20,    // OR 20 m movement, whichever comes first
    },
    async (location) => {
      const { latitude, longitude } = location.coords;
      const now = new Date().toISOString();

      // Run DB upsert + broadcast in parallel — non-fatal if either fails
      await Promise.allSettled([
        supabase.from('session_locations').upsert(
          { session_id: sessionId, user_id: userId, latitude, longitude, updated_at: now },
          { onConflict: 'session_id,user_id' }
        ),
        channel.send({
          type: 'broadcast',
          event: 'location_update',
          payload: { userId, latitude, longitude, timestamp: Date.now() },
        }),
      ]);
    }
  ).then((sub) => {
    locationSubscription = sub;
  }).catch((err) => {
    console.warn('[location] watchPositionAsync failed:', (err as Error).message);
  });
}

/**
 * Stop the location watcher.
 * Call on session end or component unmount.
 */
export function stopLocationTracking(): void {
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
      accuracy: Location.Accuracy.Balanced,
    });
    return { latitude: loc.coords.latitude, longitude: loc.coords.longitude };
  } catch {
    return null;
  }
}
