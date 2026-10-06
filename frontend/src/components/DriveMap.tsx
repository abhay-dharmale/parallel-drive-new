import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Linking,
  Platform,
  ActivityIndicator,
} from 'react-native';
import { useTheme } from '../utils/theme';
import { Typography, Spacing, BorderRadius, Shadows } from '../utils/tokens';
import { DestinationData, ProximityData } from '../context/AppContext';

// Safely attempt to load MapLibre — the entire block must be guarded.
// On some new-architecture builds, even accessing properties of the required
// module can throw a TurboModule error. We catch ALL of it.
let MapLibreGL: any = null;
try {
  const _ml = require('@maplibre/maplibre-react-native');
  // Verify the native module is actually present by checking a key export
  if (_ml && typeof _ml === 'object') {
    // setAccessToken must be called before the map renders (required by MapLibre)
    try {
      if (typeof _ml.setAccessToken === 'function') {
        _ml.setAccessToken(null); // null = no access token (OpenFreeMap tiles)
      } else if (_ml.default && typeof _ml.default.setAccessToken === 'function') {
        _ml.default.setAccessToken(null);
      }
    } catch {
      // Safe fallback if setAccessToken throws on custom binary
    }
    // Verify MapView exists — if not, the native binary isn't linked
    const hasMapView = !!(
      _ml.MapView ||
      _ml.default?.MapView ||
      (_ml.default && _ml.default.MapView)
    );
    if (hasMapView) {
      MapLibreGL = _ml;
    }
  }
} catch {
  // Native module not available — will use fallback panel
  MapLibreGL = null;
}

interface MapErrorBoundaryProps {
  fallback: React.ReactNode;
  children: React.ReactNode;
}

interface MapErrorBoundaryState {
  hasError: boolean;
}

class MapErrorBoundary extends React.Component<MapErrorBoundaryProps, MapErrorBoundaryState> {
  state: MapErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): MapErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error): void {
    console.warn('[DriveMap] Native map failed to render, using fallback panel:', error?.message);
  }

  render(): React.ReactNode {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

interface DriveMapProps {
  myLocation: { latitude: number; longitude: number } | null;
  partnerLocation?: { latitude: number; longitude: number } | null;
  partnerProximity: ProximityData | null;
  destination: DestinationData | null;
  onChangeDestination: () => void;
  style?: object;
}

export default function DriveMap({
  myLocation,
  partnerLocation,
  partnerProximity,
  destination,
  onChangeDestination,
  style,
}: DriveMapProps): React.ReactElement {
  const { colors, isDark } = useTheme();

  const [mapError, setMapError] = useState<boolean>(!MapLibreGL);
  const [mapLoaded, setMapLoaded] = useState<boolean>(false);
  const cameraRef = useRef<any>(null);
  const hasFittedInitialCamera = useRef<boolean>(false);

  const styleUrl = isDark
    ? 'https://tiles.openfreemap.org/styles/dark'
    : 'https://tiles.openfreemap.org/styles/liberty';

  // ── Open external navigation ──────────────────────────────────
  const openExternalMaps = useCallback(
    (app: 'google' | 'apple') => {
      const destLat = destination?.lat ?? partnerLocation?.latitude;
      const destLng = destination?.lng ?? partnerLocation?.longitude;

      if (!destLat || !destLng) return;

      const url =
        app === 'apple' && Platform.OS === 'ios'
          ? `http://maps.apple.com/?daddr=${destLat},${destLng}&dirflg=d`
          : `https://www.google.com/maps/dir/?api=1&destination=${destLat},${destLng}&travelmode=driving`;

      Linking.openURL(url).catch((err) => {
        console.warn('[maps] could not open external navigation:', err);
      });
    },
    [destination, partnerLocation]
  );

  // ── Recenter camera ──────────────────────────────────────────
  const handleRecenter = useCallback(() => {
    if (!cameraRef.current || !myLocation) return;

    const coords: [number, number][] = [[myLocation.longitude, myLocation.latitude]];

    if (partnerLocation) {
      coords.push([partnerLocation.longitude, partnerLocation.latitude]);
    }
    if (destination) {
      coords.push([destination.lng, destination.lat]);
    }

    if (coords.length === 1) {
      cameraRef.current.setCamera({
        centerCoordinate: coords[0],
        zoomLevel: 14,
        animationDuration: 800,
      });
    } else {
      // Calculate bounding box
      let minLng = coords[0][0];
      let maxLng = coords[0][0];
      let minLat = coords[0][1];
      let maxLat = coords[0][1];

      coords.forEach(([lng, lat]) => {
        minLng = Math.min(minLng, lng);
        maxLng = Math.max(maxLng, lng);
        minLat = Math.min(minLat, lat);
        maxLat = Math.max(maxLat, lat);
      });

      cameraRef.current.fitBounds(
        [maxLng, maxLat],
        [minLng, minLat],
        [60, 60, 60, 60],
        800
      );
    }
  }, [myLocation, partnerLocation, destination]);

  // Fit bounds once on map loaded
  useEffect(() => {
    if (mapLoaded && !hasFittedInitialCamera.current && myLocation) {
      hasFittedInitialCamera.current = true;
      handleRecenter();
    }
  }, [mapLoaded, myLocation, handleRecenter]);

  // Recenter when destination changes substantially
  useEffect(() => {
    if (mapLoaded && destination) {
      handleRecenter();
    }
  }, [destination?.lat, destination?.lng, mapLoaded, handleRecenter]);

  // Route GeoJSON overview line
  const routeGeoJSON = useMemo(() => {
    if (!myLocation || !destination) return null;
    return {
      type: 'Feature' as const,
      geometry: {
        type: 'LineString' as const,
        coordinates: [
          [myLocation.longitude, myLocation.latitude],
          [destination.lng, destination.lat],
        ],
      },
      properties: {},
    };
  }, [myLocation?.latitude, myLocation?.longitude, destination?.lat, destination?.lng]);

  // ── Fallback Panel Component ──────────────────────────────────
  const renderFallbackPanel = () => (
    <View
      style={[
        styles.fallbackCard,
        {
          backgroundColor: isDark
            ? colors.surfaceContainerLow
            : colors.surfaceContainerLowest,
          borderColor: colors.divider,
        },
      ]}
    >
      <View style={styles.fallbackHeader}>
        <View style={styles.radarIconContainer}>
          <Text style={styles.radarIcon}>🧭</Text>
        </View>
        <View style={styles.fallbackHeaderText}>
          <Text style={[styles.fallbackTitle, { color: colors.onSurface }]}>
            Driving Companion
          </Text>
          <Text style={[styles.fallbackSubtitle, { color: colors.onSurfaceVariant }]}>
            {partnerProximity
              ? `${partnerProximity.distance.toFixed(1)} km apart • Heading ${partnerProximity.direction}`
              : 'Waiting for partner location...'}
          </Text>
        </View>
      </View>

      {/* Proximity / Status Details */}
      <View style={styles.statusGrid}>
        <View
          style={[
            styles.statusTile,
            {
              backgroundColor: isDark
                ? colors.surfaceContainer
                : colors.surfaceContainerLow,
            },
          ]}
        >
          <Text style={[styles.tileLabel, { color: colors.onSurfaceVariant }]}>
            PROXIMITY
          </Text>
          <Text style={[styles.tileValue, { color: colors.primary }]}>
            {partnerProximity ? `${partnerProximity.distance.toFixed(1)} km` : '—'}
          </Text>
          <Text style={[styles.tileSub, { color: colors.onSurfaceVariant }]}>
            {partnerProximity?.direction ? `Direction: ${partnerProximity.direction}` : 'Syncing'}
          </Text>
        </View>

        <View
          style={[
            styles.statusTile,
            {
              backgroundColor: isDark
                ? colors.surfaceContainer
                : colors.surfaceContainerLow,
            },
          ]}
        >
          <Text style={[styles.tileLabel, { color: colors.onSurfaceVariant }]}>
            ESTIMATED TIME
          </Text>
          <Text style={[styles.tileValue, { color: colors.onSurface }]}>
            {partnerProximity?.etaMinutes ? `~${partnerProximity.etaMinutes} min` : '—'}
          </Text>
          <Text style={[styles.tileSub, { color: colors.onSurfaceVariant }]}>
            Relative ETA
          </Text>
        </View>
      </View>

      {/* Destination row */}
      <View
        style={[
          styles.destRow,
          {
            backgroundColor: isDark
              ? colors.surfaceContainer
              : colors.surfaceContainerLow,
            borderColor: colors.divider,
          },
        ]}
      >
        <View style={styles.destInfo}>
          <Text style={[styles.destLabel, { color: colors.onSurfaceVariant }]}>
            DESTINATION
          </Text>
          <Text
            style={[styles.destName, { color: colors.onSurface }]}
            numberOfLines={1}
          >
            {destination?.name ?? 'No destination set'}
          </Text>
        </View>
        <TouchableOpacity
          onPress={onChangeDestination}
          style={[styles.changeBtn, { backgroundColor: colors.primary }]}
          accessibilityRole="button"
          accessibilityLabel="Change destination"
        >
          <Text style={[styles.changeBtnText, { color: colors.onPrimary }]}>
            {destination ? 'Edit' : 'Set'}
          </Text>
        </TouchableOpacity>
      </View>

      {/* External Navigation Launchers */}
      <View style={styles.navRow}>
        <TouchableOpacity
          onPress={() => openExternalMaps('google')}
          style={[
            styles.navBtn,
            {
              backgroundColor: isDark
                ? colors.surfaceContainerHigh
                : colors.surfaceContainer,
            },
          ]}
          disabled={!destination && !partnerLocation}
          accessibilityRole="button"
          accessibilityLabel="Open in Google Maps"
        >
          <Text style={styles.navBtnIcon}>🗺️</Text>
          <Text style={[styles.navBtnText, { color: colors.onSurface }]}>
            Google Maps
          </Text>
        </TouchableOpacity>

        {Platform.OS === 'ios' && (
          <TouchableOpacity
            onPress={() => openExternalMaps('apple')}
            style={[
              styles.navBtn,
              {
                backgroundColor: isDark
                  ? colors.surfaceContainerHigh
                  : colors.surfaceContainer,
              },
            ]}
            disabled={!destination && !partnerLocation}
            accessibilityRole="button"
            accessibilityLabel="Open in Apple Maps"
          >
            <Text style={styles.navBtnIcon}>🧭</Text>
            <Text style={[styles.navBtnText, { color: colors.onSurface }]}>
              Apple Maps
            </Text>
          </TouchableOpacity>
        )}
      </View>
    </View>
  );

  // If MapLibre is not available or errored, render Fallback Panel
  if (mapError || !MapLibreGL) {
    return (
      <View style={[styles.container, style]}>
        {renderFallbackPanel()}
      </View>
    );
  }

  const _exports = MapLibreGL.default ?? MapLibreGL;
  const MapView = _exports.MapView;
  const Camera = _exports.Camera;
  const PointAnnotation = _exports.PointAnnotation;
  const ShapeSource = _exports.ShapeSource;
  const LineLayer = _exports.LineLayer;

  // If any core component is missing, fall back gracefully to the radar companion panel
  if (!MapView || !Camera || !PointAnnotation || !ShapeSource || !LineLayer) {
    return (
      <View style={[styles.container, style]}>
        {renderFallbackPanel()}
      </View>
    );
  }

  return (
    <View style={[styles.container, style]}>
      <MapErrorBoundary fallback={renderFallbackPanel()}>
        <MapView
          style={styles.map}
          styleURL={styleUrl}
          logoEnabled={false}
          attributionEnabled={false}
          onDidFinishLoadingMap={() => setMapLoaded(true)}
          onDidFailLoadingMap={() => setMapError(true)}
        >
          <Camera
            ref={cameraRef}
            defaultSettings={{
              centerCoordinate: myLocation
                ? [myLocation.longitude, myLocation.latitude]
                : [0, 0],
              zoomLevel: 13,
            }}
          />

          {/* User Marker */}
          {myLocation && (
            <PointAnnotation
              id="my-location"
              coordinate={[myLocation.longitude, myLocation.latitude]}
            >
              <View style={[styles.myMarker, { borderColor: colors.primary }]}>
                <View style={[styles.myMarkerDot, { backgroundColor: colors.primary }]} />
              </View>
            </PointAnnotation>
          )}

          {/* Partner Marker */}
          {partnerLocation && (
            <PointAnnotation
              id="partner-location"
              coordinate={[partnerLocation.longitude, partnerLocation.latitude]}
            >
              <View style={[styles.partnerMarker, { borderColor: colors.tertiary }]}>
                <Text style={styles.markerEmoji}>🚗</Text>
              </View>
            </PointAnnotation>
          )}

          {/* Destination Marker */}
          {destination && (
            <PointAnnotation
              id="destination-location"
              coordinate={[destination.lng, destination.lat]}
            >
              <View style={styles.destMarker}>
                <Text style={styles.markerEmoji}>🎯</Text>
              </View>
            </PointAnnotation>
          )}

          {/* Route Line Overview */}
          {routeGeoJSON && (
            <ShapeSource id="route-overview" shape={routeGeoJSON}>
              <LineLayer
                id="route-overview-line"
                style={{
                  lineColor: colors.primary,
                  lineWidth: 3,
                  lineOpacity: 0.8,
                  lineDasharray: [2, 2],
                }}
              />
            </ShapeSource>
          )}
        </MapView>

        {/* Recenter button */}
        <TouchableOpacity
          style={[
            styles.recenterBtn,
            {
              backgroundColor: isDark
                ? colors.surfaceContainerHighest
                : colors.surfaceContainerLowest,
            },
          ]}
          onPress={handleRecenter}
          accessibilityRole="button"
          accessibilityLabel="Recenter map"
          activeOpacity={0.8}
        >
          <Text style={[styles.recenterIcon, { color: colors.primary }]}>🎯</Text>
        </TouchableOpacity>

        {/* Map Attribution */}
        <View style={styles.attributionContainer} pointerEvents="none">
          <Text style={[styles.attributionText, { color: colors.outline }]}>
            © OpenFreeMap • © OpenStreetMap
          </Text>
        </View>
      </MapErrorBoundary>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    borderRadius: BorderRadius.xl,
    overflow: 'hidden',
    minHeight: 240,
    position: 'relative',
  },
  map: {
    ...StyleSheet.absoluteFillObject,
  },
  recenterBtn: {
    position: 'absolute',
    right: Spacing.md,
    bottom: Spacing.xl,
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
    ...Shadows.card,
    zIndex: 10,
  },
  recenterIcon: {
    fontSize: 20,
  },
  attributionContainer: {
    position: 'absolute',
    left: Spacing.sm,
    bottom: Spacing.xs,
    paddingHorizontal: Spacing.xs,
    backgroundColor: 'rgba(0,0,0,0.3)',
    borderRadius: 4,
  },
  attributionText: {
    fontSize: 9,
  },
  myMarker: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: '#FFFFFF',
    borderWidth: 3,
    alignItems: 'center',
    justifyContent: 'center',
    ...Shadows.card,
  },
  myMarkerDot: {
    width: 12,
    height: 12,
    borderRadius: 6,
  },
  partnerMarker: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: '#FFFFFF',
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
    ...Shadows.card,
  },
  destMarker: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  markerEmoji: {
    fontSize: 20,
  },
  fallbackCard: {
    borderRadius: BorderRadius.xl,
    padding: Spacing.lg,
    borderWidth: 1,
    ...Shadows.card,
  },
  fallbackHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: Spacing.md,
  },
  radarIconContainer: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: 'rgba(75, 136, 255, 0.12)',
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: Spacing.md,
  },
  radarIcon: {
    fontSize: 22,
  },
  fallbackHeaderText: {
    flex: 1,
  },
  fallbackTitle: {
    ...Typography.titleMd,
    fontWeight: '700',
  },
  fallbackSubtitle: {
    ...Typography.bodySm,
    marginTop: 2,
  },
  statusGrid: {
    flexDirection: 'row',
    gap: Spacing.sm,
    marginBottom: Spacing.md,
  },
  statusTile: {
    flex: 1,
    padding: Spacing.md,
    borderRadius: BorderRadius.lg,
  },
  tileLabel: {
    ...Typography.labelMd,
    fontSize: 11,
    letterSpacing: 0.5,
  },
  tileValue: {
    ...Typography.titleLg,
    fontSize: 20,
    fontWeight: '800',
    marginVertical: 4,
  },
  tileSub: {
    ...Typography.bodySm,
    fontSize: 12,
  },
  destRow: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: Spacing.md,
    borderRadius: BorderRadius.lg,
    borderWidth: 1,
    marginBottom: Spacing.md,
  },
  destInfo: {
    flex: 1,
    marginRight: Spacing.md,
  },
  destLabel: {
    ...Typography.labelMd,
    fontSize: 10,
    letterSpacing: 0.5,
  },
  destName: {
    ...Typography.titleMd,
    fontSize: 15,
    fontWeight: '600',
    marginTop: 2,
  },
  changeBtn: {
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.xs + 2,
    borderRadius: BorderRadius.full,
  },
  changeBtnText: {
    ...Typography.labelLg,
    fontWeight: '700',
    fontSize: 13,
  },
  navRow: {
    flexDirection: 'row',
    gap: Spacing.sm,
  },
  navBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: Spacing.sm + 2,
    borderRadius: BorderRadius.lg,
    gap: Spacing.xs,
  },
  navBtnIcon: {
    fontSize: 16,
  },
  navBtnText: {
    ...Typography.labelLg,
    fontWeight: '600',
    fontSize: 13,
  },
});
