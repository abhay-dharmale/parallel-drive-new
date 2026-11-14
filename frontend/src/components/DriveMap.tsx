import React, { useState, useRef, useEffect, useCallback, useMemo, memo } from 'react';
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
import { RouteGeometry, RouteOption } from '../services/routingService';

// Safely load MapLibre v11 components with fallback isolation
let MapLibreComponents: {
  Map: any;
  Camera: any;
  Marker: any;
  GeoJSONSource: any;
  Layer: any;
} | null = null;

try {
  const _ml = require('@maplibre/maplibre-react-native');
  const MapComp = _ml.Map || _ml.default?.Map;
  const CameraComp = _ml.Camera || _ml.default?.Camera;
  const MarkerComp = _ml.Marker || _ml.default?.Marker;
  const GeoJSONSourceComp = _ml.GeoJSONSource || _ml.default?.GeoJSONSource;
  const LayerComp = _ml.Layer || _ml.default?.Layer;

  if (MapComp && CameraComp && MarkerComp && GeoJSONSourceComp && LayerComp) {
    MapLibreComponents = {
      Map: MapComp,
      Camera: CameraComp,
      Marker: MarkerComp,
      GeoJSONSource: GeoJSONSourceComp,
      Layer: LayerComp,
    };
  }
} catch {
  MapLibreComponents = null;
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
    console.warn('[DriveMap] Native map failed to render, using fallback:', error?.message);
  }

  render(): React.ReactNode {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

export type MapFocusTarget = 'destination' | 'partner' | 'user';

export interface DriveMapProps {
  myLocation: { latitude: number; longitude: number } | null;
  partnerLocation?: { latitude: number; longitude: number } | null;
  partnerProximity?: ProximityData | null;
  destination: DestinationData | null;
  routeGeometry: RouteGeometry | null;
  alternativeRoutes?: RouteOption[];
  selectedRouteId?: string;
  onSelectRoute?: (route: RouteOption) => void;
  focusedTarget?: MapFocusTarget;
  onRecenterPress?: () => void;
  style?: object;
}

function DriveMapComponent({
  myLocation,
  partnerLocation,
  partnerProximity,
  destination,
  routeGeometry,
  alternativeRoutes,
  selectedRouteId,
  onSelectRoute,
  focusedTarget = 'destination',
  style,
}: DriveMapProps): React.ReactElement {
  const { colors, isDark } = useTheme();

  const [mapError, setMapError] = useState<boolean>(!MapLibreComponents);
  const [mapLoaded, setMapLoaded] = useState<boolean>(false);
  const cameraRef = useRef<any>(null);
  const hasFittedInitialRef = useRef<boolean>(false);
  const lastTargetRef = useRef<MapFocusTarget>(focusedTarget);

  const styleUrl = isDark
    ? 'https://tiles.openfreemap.org/styles/dark'
    : 'https://tiles.openfreemap.org/styles/liberty';

  // ── Open external navigation ──────────────────────────────────
  const openExternalMaps = useCallback(() => {
    const targetLat =
      focusedTarget === 'partner'
        ? partnerLocation?.latitude
        : destination?.lat ?? partnerLocation?.latitude;
    const targetLng =
      focusedTarget === 'partner'
        ? partnerLocation?.longitude
        : destination?.lng ?? partnerLocation?.longitude;

    if (!targetLat || !targetLng) return;

    const url =
      Platform.OS === 'ios'
        ? `http://maps.apple.com/?daddr=${targetLat},${targetLng}&dirflg=d`
        : `https://www.google.com/maps/dir/?api=1&destination=${targetLat},${targetLng}&travelmode=driving`;

    Linking.openURL(url).catch((err) => {
      console.warn('[maps] could not open external navigation:', err);
    });
  }, [focusedTarget, destination, partnerLocation]);

  // ── Recenter Camera ──────────────────────────────────────────
  const handleRecenter = useCallback(() => {
    const cam = cameraRef.current;
    if (!cam) return;

    // Collect active coordinates
    const points: [number, number][] = [];

    if (myLocation) {
      points.push([myLocation.longitude, myLocation.latitude]);
    }

    if (focusedTarget === 'partner' && partnerLocation) {
      points.push([partnerLocation.longitude, partnerLocation.latitude]);
    } else if (focusedTarget === 'destination' && destination) {
      points.push([destination.lng, destination.lat]);
    } else {
      if (destination) points.push([destination.lng, destination.lat]);
      if (partnerLocation) points.push([partnerLocation.longitude, partnerLocation.latitude]);
    }

    if (points.length === 0) return;

    if (points.length === 1) {
      if (typeof cam.flyTo === 'function') {
        cam.flyTo({ center: points[0], zoom: 15, duration: 800 });
      } else if (typeof cam.easeTo === 'function') {
        cam.easeTo({ center: points[0], zoom: 15, duration: 800 });
      }
      return;
    }

    // Compute bounding box: [west, south, east, north] = [minLng, minLat, maxLng, maxLat]
    let minLng = points[0][0];
    let maxLng = points[0][0];
    let minLat = points[0][1];
    let maxLat = points[0][1];

    points.forEach(([lng, lat]) => {
      minLng = Math.min(minLng, lng);
      maxLng = Math.max(maxLng, lng);
      minLat = Math.min(minLat, lat);
      maxLat = Math.max(maxLat, lat);
    });

    // Add padding if points are extremely close
    if (Math.abs(maxLng - minLng) < 0.001) {
      minLng -= 0.002;
      maxLng += 0.002;
    }
    if (Math.abs(maxLat - minLat) < 0.001) {
      minLat -= 0.002;
      maxLat += 0.002;
    }

    if (typeof cam.fitBounds === 'function') {
      cam.fitBounds([minLng, minLat, maxLng, maxLat], {
        padding: { top: 50, right: 50, bottom: 50, left: 50 },
        duration: 800,
      });
    }
  }, [myLocation, partnerLocation, destination, focusedTarget]);

  // Initial fit when map first finishes loading
  useEffect(() => {
    if (mapLoaded && !hasFittedInitialRef.current && myLocation) {
      hasFittedInitialRef.current = true;
      handleRecenter();
    }
  }, [mapLoaded, myLocation, handleRecenter]);

  // Focus when focusedTarget changes
  useEffect(() => {
    if (mapLoaded && lastTargetRef.current !== focusedTarget) {
      lastTargetRef.current = focusedTarget;
      handleRecenter();
    }
  }, [focusedTarget, mapLoaded, handleRecenter]);

  // Prepare GeoJSON for the road-route line
  const routeGeoJSON = useMemo(() => {
    if (!routeGeometry || !routeGeometry.coordinates || routeGeometry.coordinates.length < 2) {
      return null;
    }
    return {
      type: 'Feature' as const,
      geometry: routeGeometry,
      properties: {},
    };
  }, [routeGeometry]);

  // Prepare GeoJSON for alternative road-route options
  // Displays the unselected route(s) as dashed lines so all options remain visible on the map
  const alternativeGeoJSONs = useMemo(() => {
    if (!alternativeRoutes || alternativeRoutes.length <= 1) return [];
    const activeId = selectedRouteId || alternativeRoutes.find((r) => r.isPrimary)?.id;
    return alternativeRoutes
      .filter((r) => r.id !== activeId && r.geometry?.coordinates && r.geometry.coordinates.length >= 2)
      .map((r) => ({
        id: r.id,
        feature: {
          type: 'Feature' as const,
          geometry: r.geometry,
          properties: {},
        },
      }));
  }, [alternativeRoutes, selectedRouteId]);

  // ── Compact Map Placeholder / Fallback ────────────────────────
  const renderFallback = () => (
    <View
      style={[
        styles.fallbackContainer,
        {
          backgroundColor: isDark
            ? colors.surfaceContainerLow
            : colors.surfaceContainerLowest,
          borderColor: colors.divider,
        },
      ]}
    >
      <View style={styles.fallbackContent}>
        <View style={styles.fallbackIconBadge}>
          <Text style={[styles.fallbackIcon, { color: colors.primary }]}>◈</Text>
        </View>
        <Text style={[styles.fallbackTitle, { color: colors.onSurface }]}>
          Live Navigation Map
        </Text>
        <Text style={[styles.fallbackSubtitle, { color: colors.onSurfaceVariant }]}>
          {myLocation
            ? 'Interactive map initializing...'
            : 'Acquiring GPS fix for live map...'}
        </Text>

        <TouchableOpacity
          onPress={openExternalMaps}
          style={[styles.externalBtn, { backgroundColor: colors.primary }]}
          disabled={!destination && !partnerLocation}
          accessibilityRole="button"
          accessibilityLabel="Open in Google Maps"
          activeOpacity={0.8}
        >
          <Text style={[styles.externalBtnText, { color: colors.onPrimary }]}>
            Open in Google Maps
          </Text>
        </TouchableOpacity>
      </View>
    </View>
  );

  if (mapError || !MapLibreComponents) {
    return <View style={[styles.container, style]}>{renderFallback()}</View>;
  }

  const { Map, Camera, Marker, GeoJSONSource, Layer } = MapLibreComponents;

  const initialCenter: [number, number] = myLocation
    ? [myLocation.longitude, myLocation.latitude]
    : [73.8567, 18.5204];

  return (
    <View style={[styles.container, style]}>
      <MapErrorBoundary fallback={renderFallback()}>
        <Map
          style={styles.map}
          mapStyle={styleUrl}
          logo={false}
          attribution={false}
          onDidFinishLoadingMap={() => {
            setMapLoaded(true);
            setMapError(false);
          }}
          onDidFailLoadingMap={() => {
            setMapError(true);
          }}
        >
          <Camera
            ref={cameraRef}
            initialViewState={{
              center: initialCenter,
              zoom: 13.5,
            }}
          />

          {/* User Location Marker */}
          {myLocation && (
            <Marker
              id="user-location-marker"
              lngLat={[myLocation.longitude, myLocation.latitude]}
            >
              <View style={[styles.myMarker, { borderColor: colors.primary }]}>
                <View style={[styles.myMarkerDot, { backgroundColor: colors.primary }]} />
              </View>
            </Marker>
          )}

          {/* Partner Location Marker */}
          {partnerLocation && (
            <Marker
              id="partner-location-marker"
              lngLat={[partnerLocation.longitude, partnerLocation.latitude]}
            >
              <View style={[styles.partnerMarker, { borderColor: colors.tertiary }]}>
                <View style={[styles.partnerMarkerDot, { backgroundColor: colors.tertiary }]} />
              </View>
            </Marker>
          )}

          {/* Destination Marker */}
          {destination && (
            <Marker
              id="destination-location-marker"
              lngLat={[destination.lng, destination.lat]}
            >
              <View style={[styles.destMarker, { borderColor: colors.primary }]}>
                <View style={[styles.destMarkerDot, { backgroundColor: colors.primary }]} />
              </View>
            </Marker>
          )}

          {/* Alternative Routes Lines (Subtle/Dashed) */}
          {alternativeGeoJSONs.map((alt) => (
            <GeoJSONSource key={alt.id} id={`alt-route-source-${alt.id}`} data={alt.feature}>
              <Layer
                id={`alt-route-line-${alt.id}`}
                type="line"
                paint={{
                  'line-color': isDark ? '#7C8BA1' : '#94A3B8',
                  'line-width': 3.5,
                  'line-opacity': 0.7,
                  'line-dasharray': [2, 2],
                  'line-cap': 'round',
                  'line-join': 'round',
                }}
              />
            </GeoJSONSource>
          ))}

          {/* Road-Following Route Line */}
          {routeGeoJSON && (
            <GeoJSONSource id="road-route-source" data={routeGeoJSON}>
              <Layer
                id="road-route-line-casing"
                type="line"
                paint={{
                  'line-color': isDark ? '#0A1E4A' : '#FFFFFF',
                  'line-width': 7,
                  'line-opacity': 0.8,
                  'line-cap': 'round',
                  'line-join': 'round',
                }}
              />
              <Layer
                id="road-route-line"
                type="line"
                paint={{
                  'line-color': colors.primary,
                  'line-width': 4.5,
                  'line-opacity': 0.95,
                  'line-cap': 'round',
                  'line-join': 'round',
                }}
              />
            </GeoJSONSource>
          )}
        </Map>

        {/* Floating Route Options Bar */}
        {alternativeRoutes && alternativeRoutes.length > 1 && (
          <View style={styles.routePillsContainer} pointerEvents="box-none">
            {alternativeRoutes.map((route, idx) => {
              const isSelected = selectedRouteId
                ? route.id === selectedRouteId
                : route.isPrimary ?? idx === 0;
              const mins = Math.round(route.durationSeconds / 60);
              const km = (route.distanceMeters / 1000).toFixed(1);

              return (
                <TouchableOpacity
                  key={route.id}
                  style={[
                    styles.routePill,
                    isSelected
                      ? [styles.routePillSelected, { backgroundColor: colors.primary }]
                      : [
                          styles.routePillUnselected,
                          {
                            backgroundColor: isDark
                              ? 'rgba(15, 23, 42, 0.88)'
                              : 'rgba(255, 255, 255, 0.94)',
                            borderColor: colors.divider,
                          },
                        ],
                  ]}
                  onPress={() => onSelectRoute?.(route)}
                  activeOpacity={0.8}
                  accessibilityRole="button"
                  accessibilityLabel={`Select Route ${idx + 1}: ${mins} min`}
                >
                  <View style={styles.routePillHeader}>
                    <Text
                      style={[
                        styles.routePillTitle,
                        { color: isSelected ? '#FFFFFF' : colors.onSurface },
                      ]}
                    >
                      {`Route ${idx + 1}`}
                    </Text>
                    {isSelected && (
                      <View style={styles.routePillCheck}>
                        <Text style={styles.routePillCheckText}>✓</Text>
                      </View>
                    )}
                  </View>
                  <Text
                    style={[
                      styles.routePillSubtitle,
                      {
                        color: isSelected ? 'rgba(255,255,255,0.92)' : colors.onSurfaceVariant,
                      },
                    ]}
                  >
                    {`${mins} min (${km} km)`}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>
        )}

        {/* Recenter Button */}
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
          accessibilityLabel="Recenter map bounds"
          activeOpacity={0.8}
        >
          <Text style={[styles.recenterIcon, { color: colors.onSurface }]}>⌖</Text>
        </TouchableOpacity>

        {/* Open in external navigation button */}
        <TouchableOpacity
          style={[
            styles.externalFloatingBtn,
            {
              backgroundColor: isDark
                ? colors.surfaceContainerHighest
                : colors.surfaceContainerLowest,
            },
          ]}
          onPress={openExternalMaps}
          accessibilityRole="button"
          accessibilityLabel="Open turn-by-turn navigation in Google Maps"
          activeOpacity={0.8}
        >
          <Text style={[styles.externalFloatingIcon, { color: colors.onSurface }]}>🗺️</Text>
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

export default memo(DriveMapComponent);

const styles = StyleSheet.create({
  container: {
    borderRadius: BorderRadius.xl,
    overflow: 'hidden',
    height: 310,
    position: 'relative',
    ...Shadows.card,
  },
  map: {
    ...StyleSheet.absoluteFillObject,
  },
  routePillsContainer: {
    position: 'absolute',
    top: Spacing.sm,
    left: Spacing.sm,
    flexDirection: 'row',
    gap: Spacing.xs + 2,
    zIndex: 15,
    maxWidth: '85%',
  },
  routePill: {
    borderRadius: BorderRadius.lg,
    paddingHorizontal: Spacing.sm + 2,
    paddingVertical: Spacing.xs + 1,
    borderWidth: 1,
    minWidth: 88,
    ...Shadows.card,
  },
  routePillSelected: {
    borderColor: 'transparent',
  },
  routePillUnselected: {},
  routePillHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 4,
  },
  routePillTitle: {
    ...Typography.labelSm,
    fontWeight: '800',
    fontSize: 11,
  },
  routePillCheck: {
    width: 14,
    height: 14,
    borderRadius: 7,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
  },
  routePillCheckText: {
    color: '#1E40AF',
    fontSize: 9,
    fontWeight: '900',
    marginTop: -1,
  },
  routePillSubtitle: {
    ...Typography.bodySm,
    fontSize: 10,
    fontWeight: '600',
    marginTop: 1,
  },
  recenterBtn: {
    position: 'absolute',
    right: Spacing.md,
    bottom: Spacing.lg + 16,
    width: 42,
    height: 42,
    borderRadius: 21,
    alignItems: 'center',
    justifyContent: 'center',
    ...Shadows.card,
    zIndex: 10,
  },
  recenterIcon: {
    fontSize: 18,
  },
  externalFloatingBtn: {
    position: 'absolute',
    right: Spacing.md,
    bottom: Spacing.lg + 64,
    width: 42,
    height: 42,
    borderRadius: 21,
    alignItems: 'center',
    justifyContent: 'center',
    ...Shadows.card,
    zIndex: 10,
  },
  externalFloatingIcon: {
    fontSize: 18,
  },
  attributionContainer: {
    position: 'absolute',
    left: Spacing.sm,
    bottom: Spacing.xs,
    paddingHorizontal: Spacing.xs + 2,
    paddingVertical: 2,
    backgroundColor: 'rgba(0,0,0,0.35)',
    borderRadius: 4,
  },
  attributionText: {
    fontSize: 9,
    color: '#FFFFFF',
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
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: '#FFFFFF',
    borderWidth: 2.5,
    alignItems: 'center',
    justifyContent: 'center',
    ...Shadows.card,
  },
  partnerMarkerDot: {
    width: 12,
    height: 12,
    borderRadius: 6,
  },
  destMarker: {
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: '#FFFFFF',
    borderWidth: 2.5,
    alignItems: 'center',
    justifyContent: 'center',
    ...Shadows.card,
  },
  destMarkerDot: {
    width: 12,
    height: 12,
    borderRadius: 6,
  },
  fallbackContainer: {
    flex: 1,
    borderRadius: BorderRadius.xl,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: Spacing.lg,
  },
  fallbackContent: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: Spacing.xs,
  },
  fallbackIconBadge: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: 'rgba(75, 136, 255, 0.12)',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: Spacing.xs,
  },
  fallbackIcon: {
    fontSize: 22,
  },
  fallbackTitle: {
    ...Typography.titleMd,
    fontWeight: '700',
  },
  fallbackSubtitle: {
    ...Typography.bodySm,
    textAlign: 'center',
  },
  externalBtn: {
    marginTop: Spacing.sm,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.sm,
    borderRadius: BorderRadius.full,
  },
  externalBtnText: {
    ...Typography.labelLg,
    fontWeight: '700',
    fontSize: 13,
  },
});
