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

// Remembered so navigation mode can restart the watcher at a navigation-grade cadence.
// NOTE: deliberately does NOT key on the channel object. The app recreates
// its Realtime channel during session setup, and keying watcher restarts on
// channel identity restarted the native GPS watcher on every recreation.
let activeTrackingArgs: {
  sessionId: string;
  userId: string;
  fallbackChannel: RealtimeChannel;
} | null = null;
let navigationMode = false;

// The live channel is resolved at SEND time through this provider, so
// broadcasts always go out on the current channel even after the app
// recreates it — without ever restarting the GPS watcher.
let channelProvider: (() => RealtimeChannel | null) | null = null;

export function setChannelProvider(
  provider: (() => RealtimeChannel | null) | null
): void {
  channelProvider = provider;
}

function resolveChannel(): RealtimeChannel | null {
  try {
    return channelProvider?.() ?? activeTrackingArgs?.fallbackChannel ?? null;
  } catch {
    return activeTrackingArgs?.fallbackChannel ?? null;
  }
}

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
  onLocationUpdate?: (coords: RichCoords) => void,
  force = false
): void {
  if (!sessionId || !userId || !channel) {
    console.warn('[location] startLocationTracking skipped: missing sessionId, userId, or channel');
    return;
  }

  if (onLocationUpdate) {
    currentLocationCallback = onLocationUpdate;
  }

  // Idempotence: session reconcile re-calls this on every Realtime
  // (re)subscription, and the app recreates its channel during session
  // setup. Restarting the native watcher on any of those made the Android
  // status-bar location icon blink off/on, because the icon only shows
  // while an app holds an active location request. The watcher keys on
  // session + user ONLY; the channel is resolved live at send time (see
  // setChannelProvider), so channel churn never touches the watcher.
  if (
    !force &&
    isTrackingActive &&
    activeTrackingArgs &&
    activeTrackingArgs.sessionId === sessionId &&
    activeTrackingArgs.userId === userId
  ) {
    activeTrackingArgs.fallbackChannel = channel;
    return;
  }

  activeTrackingArgs = { sessionId, userId, fallbackChannel: channel };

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
        const liveChannel = resolveChannel();
        if (liveChannel) {
          writes.push(
            liveChannel.send({
              type: 'broadcast',
              event: 'location_update',
              payload: { userId, latitude, longitude, timestamp: Date.now() },
            })
          );
        }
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
    // Close the leak: if a previous start raced this one, remove its
    // subscription instead of orphaning it (it would keep GPS running
    // forever, unreachable by stopLocationTracking).
    if (locationSubscription && locationSubscription !== sub) {
      locationSubscription.remove();
    }
    locationSubscription = sub;
  }).catch((err) => {
    console.warn('[location] watchPositionAsync failed:', (err as Error).message);
  });

  // Emit one fix immediately. The watch callback alone can leave a
  // stationary partner invisible at drive start (Android treats
  // timeInterval as a hint), so the partner marker never appeared until
  // they had already driven off.
  Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High })
    .then((loc) => {
      if (!isTrackingActive) return;
      const { latitude, longitude, heading, speed, accuracy } = loc.coords;
      if (currentLocationCallback) {
        try {
          currentLocationCallback({
            latitude,
            longitude,
            heading: heading != null && heading >= 0 ? heading : null,
            speed: speed != null && speed >= 0 ? speed : null,
            accuracy: accuracy ?? null,
          });
        } catch {
          // callback errors are logged inside the watch path; ignore here
        }
      }
      try {
        const liveChannel = resolveChannel();
        if (liveChannel) {
          Promise.resolve(
            liveChannel.send({
              type: 'broadcast',
              event: 'location_update',
              payload: { userId, latitude, longitude, timestamp: Date.now() },
            })
          ).catch(() => {});
        }
      } catch {
        // channel not ready yet — the watch ticks will follow
      }
    })
    .catch(() => {
      // No one-shot fix available; watch ticks will follow when they come.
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
    const { sessionId, userId, fallbackChannel } = activeTrackingArgs;
    // Force: the cadence genuinely changes here, so a watcher restart is
    // intended (this is the one legitimate restart besides start/stop).
    startLocationTracking(sessionId, userId, fallbackChannel, undefined, true);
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
