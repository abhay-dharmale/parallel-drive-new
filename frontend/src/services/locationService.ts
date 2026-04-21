import * as Location from 'expo-location';
import { RealtimeChannel } from '@supabase/supabase-js';
import { supabase } from './supabaseClient';

let locationInterval: ReturnType<typeof setInterval> | null = null;

/**
 * Request foreground location permissions.
 * Returns true if granted.
 */
export async function requestLocationPermission(): Promise<boolean> {
  const { status } = await Location.requestForegroundPermissionsAsync();
  return status === 'granted';
}

/**
 * Start sending location updates every 5 seconds.
 * - Upserts own row in session_locations (RLS-protected)
 * - Broadcasts raw coords on the Realtime channel (partner receives & calculates proximity locally)
 *
 * PRIVACY: raw coords are only ever stored in your own RLS-protected row
 * and broadcast over an encrypted Supabase channel. Partner never sees coords
 * on screen — only distance/direction/ETA derived locally.
 */
export function startLocationTracking(
  sessionId: string,
  userId: string,
  channel: RealtimeChannel
): void {
  if (locationInterval) stopLocationTracking(); // safety: clear any stale interval

  locationInterval = setInterval(async () => {
    try {
      const location = await Location.getCurrentPositionAsync({
        accuracy: Location.Accuracy.Balanced, // not Highest — saves battery
      });

      const { latitude, longitude } = location.coords;

      // Upsert own location row (RLS ensures only we can write this)
      await supabase.from('session_locations').upsert(
        {
          session_id: sessionId,
          user_id: userId,
          latitude,
          longitude,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'session_id,user_id' }
      );

      // Broadcast to partner (encrypted channel, partner calculates proximity)
      await channel.send({
        type: 'broadcast',
        event: 'location_update',
        payload: { userId, latitude, longitude, timestamp: Date.now() },
      });
    } catch (err) {
      // Non-fatal — missed update degrades gracefully
      console.warn('[location] update failed:', (err as Error).message);
    }
  }, 5000); // 5 seconds — battery & data efficient
}

/**
 * Stop the location tracking interval.
 * Call on session end or app background.
 */
export function stopLocationTracking(): void {
  if (locationInterval) {
    clearInterval(locationInterval);
    locationInterval = null;
  }
}

/**
 * Get current location once (for initial load).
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
