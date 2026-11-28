import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Platform,
  BackHandler,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Speech from 'expo-speech';
import * as Haptics from 'expo-haptics';
import { useTheme } from '../utils/theme';
import { Typography, Spacing, BorderRadius } from '../utils/tokens';
import { useAppState } from '../context/AppContext';
import {
  RouteResult,
  RouteStep,
  getDistanceMeters,
  fetchDrivingRoute,
  distanceToRoutePolylineMeters,
} from '../services/routingService';
import AppIcon, { IconName } from './AppIcon';
import AppButton from './AppButton';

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
  if (typeof _ml?.setAccessToken === 'function') {
    _ml.setAccessToken(null);
  }
  if (typeof _ml?.default?.setAccessToken === 'function') {
    _ml.default.setAccessToken(null);
  }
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
    console.warn('[NavigationHUD] Native map failed to render, using fallback:', error?.message);
  }

  render(): React.ReactNode {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

function getManeuverIconName(type?: string, modifier?: string): IconName {
  const t = (type || '').toLowerCase();
  const m = (modifier || '').toLowerCase();
  if (t.includes('arrive') || t.includes('destination')) return 'finish-flag';
  if (t === 'depart') return 'navigate';
  if (t.includes('roundabout') || t.includes('rotary')) return 'roundabout';
  if (t.includes('uturn') || m.includes('uturn') || m === 'u turn' || m === 'u-turn') return 'u-turn';
  if (m.includes('slight left') || m.includes('keep left')) return 'keep-left';
  if (m.includes('slight right') || m.includes('keep right')) return 'keep-right';
  if (m.includes('sharp left') || m.includes('left') || t.includes('left')) return 'turn-left';
  if (m.includes('sharp right') || m.includes('right') || t.includes('right')) return 'turn-right';
  return 'go-straight';
}

interface Props {
  visible: boolean;
  onClose: () => void;
  destination: { name: string; latitude: number; longitude: number };
  initialRoute: RouteResult;
  isPreview?: boolean;
}

export default function NavigationHUD({
  visible,
  onClose,
  destination,
  initialRoute,
  isPreview = false,
}: Props): React.ReactElement | null {
  const { colors, isDark } = useTheme();
  const insets = useSafeAreaInsets();
  const appState = useAppState();
  const userLoc = appState.myLocation;

  const [currentRoute, setCurrentRoute] = useState<RouteResult>(initialRoute);
  const [currentStepIndex, setCurrentStepIndex] = useState(0);
  const initialTurnDist = initialRoute.steps?.[0]?.distanceMeters
    ? Math.round(initialRoute.steps[0].distanceMeters)
    : 400;
  const [distanceToTurnMeters, setDistanceToTurnMeters] = useState(initialTurnDist);
  const [voiceEnabled, setVoiceEnabled] = useState(true);
  const [isFollowing, setIsFollowing] = useState(true);
  const [isRerouting, setIsRerouting] = useState(false);
  const [hasArrived, setHasArrived] = useState(false);

  const cameraRef = useRef<any>(null);
  const lastSpokenStepRef = useRef<number>(-1);
  const offRouteCountRef = useRef(0);
  const rerouteGenerationRef = useRef(0);

  // Sync route if initialRoute changes
  useEffect(() => {
    setCurrentRoute(initialRoute);
    setCurrentStepIndex(0);
  }, [initialRoute]);

  const steps: RouteStep[] = useMemo(() => {
    return currentRoute.steps || [];
  }, [currentRoute.steps]);

  const currentStep: RouteStep | undefined = steps[currentStepIndex];
  const nextStep: RouteStep | undefined = steps[currentStepIndex + 1];

  // Update maneuver progress on GPS updates
  useEffect(() => {
    if (!visible || !userLoc) return;

    // Check distance to destination
    const distToDest = getDistanceMeters(userLoc, {
      latitude: destination.latitude,
      longitude: destination.longitude,
    });

    if (distToDest < 45) {
      if (!hasArrived) {
        setHasArrived(true);
        if (voiceEnabled) {
          Speech.speak('You have arrived at your destination', { language: 'en' });
        }
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      }
      return;
    }

    if (!currentStep) return;

    // Calculate distance to current maneuver location
    const [stepLng, stepLat] = currentStep.maneuver.location;
    const distToStep = getDistanceMeters(userLoc, {
      latitude: stepLat,
      longitude: stepLng,
    });

    setDistanceToTurnMeters(Math.round(distToStep));

    // Speak upcoming maneuver instruction
    if (
      voiceEnabled &&
      lastSpokenStepRef.current !== currentStepIndex &&
      (distToStep < 400 || currentStepIndex === 0)
    ) {
      lastSpokenStepRef.current = currentStepIndex;
      Speech.speak(currentStep.maneuver.instruction, { language: 'en', rate: 1.0 });
    }

    // Advance to next step when vehicle reaches maneuver threshold
    // Speed-adaptive threshold: 35m in city traffic, up to 75m at highway speeds
    const userSpeed = (userLoc as any)?.speed ?? 0;
    const maneuverThreshold = Math.max(35, Math.min(75, userSpeed * 2.5));
    if (distToStep < maneuverThreshold && currentStepIndex < steps.length - 1) {
      setCurrentStepIndex((prev) => prev + 1);
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    }

    // Camera follow mode
    if (isFollowing && cameraRef.current) {
      const cam = cameraRef.current;
      if (typeof cam.flyTo === 'function') {
        cam.flyTo({
          center: [userLoc.longitude, userLoc.latitude],
          zoom: 16.5,
          pitch: 45,
          bearing: (userLoc as any)?.heading ?? 0,
          duration: 600,
        });
      } else if (typeof cam.setCamera === 'function') {
        cam.setCamera({
          centerCoordinate: [userLoc.longitude, userLoc.latitude],
          zoomLevel: 16.5,
          heading: (userLoc as any)?.heading ?? 0,
          pitch: 45,
          animationDuration: 600,
        });
      }
    }

    // Genuine cross-track off-route check:
    // Calculates perpendicular distance from user location to active route polyline.
    const routeCoords = currentRoute?.geometry?.coordinates;
    const distToRoute =
      routeCoords && routeCoords.length > 0
        ? distanceToRoutePolylineMeters([userLoc.longitude, userLoc.latitude], routeCoords)
        : 0;

    const gpsAccuracy = (userLoc as any)?.accuracy ?? 15;
    // Disregard noisy GPS spikes when accuracy is degraded (> 40m)
    const isReliableGPS = gpsAccuracy <= 40;
    const OFF_ROUTE_THRESHOLD_METERS = 50;

    if (isReliableGPS && distToRoute > OFF_ROUTE_THRESHOLD_METERS) {
      offRouteCountRef.current += 1;
      // Require 3 consecutive reliable off-route samples
      if (offRouteCountRef.current >= 3 && !isRerouting) {
        offRouteCountRef.current = 0;
        const rerouteGen = ++rerouteGenerationRef.current;
        setIsRerouting(true);
        fetchDrivingRoute(userLoc, destination, { purpose: 'reroute' })
          .then((newRoute) => {
            if (rerouteGen !== rerouteGenerationRef.current) return;
            if (newRoute && newRoute.steps && newRoute.steps.length > 0) {
              setCurrentRoute(newRoute);
              setCurrentStepIndex(0);
              lastSpokenStepRef.current = -1;
              offRouteCountRef.current = 0;
              if (voiceEnabled) {
                Speech.speak('Rerouting', { language: 'en' });
              }
            }
          })
          .catch((err) => {
            console.warn('[NavigationHUD] Reroute failed:', err);
          })
          .finally(() => {
            if (rerouteGen === rerouteGenerationRef.current) {
              setIsRerouting(false);
            }
          });
      }
    } else if (isReliableGPS && distToRoute <= OFF_ROUTE_THRESHOLD_METERS) {
      offRouteCountRef.current = 0;
    }
  }, [
    visible,
    userLoc,
    destination,
    currentStep,
    currentStepIndex,
    steps,
    hasArrived,
    voiceEnabled,
    isFollowing,
    isRerouting,
    currentRoute,
  ]);

  // Hardware back press listener to close HUD safely without leaving orphaned state
  useEffect(() => {
    if (!visible) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      Speech.stop();
      onClose();
      return true;
    });
    return () => sub.remove();
  }, [visible, onClose]);

  const handleToggleVoice = useCallback(() => {
    setVoiceEnabled((prev) => {
      const next = !prev;
      if (!next) {
        Speech.stop();
      }
      return next;
    });
  }, []);

  const handleRecenter = useCallback(() => {
    setIsFollowing(true);
    if (userLoc && cameraRef.current) {
      const cam = cameraRef.current;
      if (typeof cam.flyTo === 'function') {
        cam.flyTo({
          center: [userLoc.longitude, userLoc.latitude],
          zoom: 16.5,
          pitch: 45,
          bearing: (userLoc as any)?.heading ?? 0,
          duration: 600,
        });
      } else if (typeof cam.setCamera === 'function') {
        cam.setCamera({
          centerCoordinate: [userLoc.longitude, userLoc.latitude],
          zoomLevel: 16.5,
          heading: (userLoc as any)?.heading ?? 0,
          pitch: 45,
          animationDuration: 600,
        });
      }
    }
  }, [userLoc]);

  const handleEndNavigation = useCallback(() => {
    Speech.stop();
    onClose();
  }, [onClose]);

  if (!visible) return null;

  const styleUrl = isDark
    ? 'https://tiles.openfreemap.org/styles/dark'
    : 'https://tiles.openfreemap.org/styles/liberty';

  const routeGeoJSON = {
    type: 'Feature' as const,
    properties: {},
    geometry: currentRoute.geometry,
  };

  const distToTurnFormatted =
    distanceToTurnMeters >= 1000
      ? `${(distanceToTurnMeters / 1000).toFixed(1)} km`
      : `${distanceToTurnMeters} m`;

  const remainingDistFormatted =
    currentRoute.distanceMeters >= 1000
      ? `${(currentRoute.distanceMeters / 1000).toFixed(1)} km`
      : `${Math.round(currentRoute.distanceMeters)} m`;

  const remainingMinutes = Math.max(1, Math.round(currentRoute.durationSeconds / 60));
  const etaDate = new Date(Date.now() + currentRoute.durationSeconds * 1000);
  const etaFormatted = etaDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  const renderFallbackMap = () => (
    <View style={[styles.fallbackMap, { backgroundColor: '#070C20' }]}>
      {/* Visual Vector Road Background */}
      <View style={styles.previewRoadCanvas}>
        {/* Perspective grid lines */}
        <View style={[styles.previewGridLine, { top: '30%', transform: [{ rotate: '-25deg' }] }]} />
        <View style={[styles.previewGridLine, { top: '55%', transform: [{ rotate: '15deg' }] }]} />
        {/* Road ribbon */}
        <View style={styles.previewRoadRibbon} />
        <View style={[styles.previewRouteLine, { borderColor: colors.cobalt }]} />
        {/* Destination flag pin */}
        <View style={styles.previewDestMarker}>
          <AppIcon name="finish-flag" size={24} color="#5CE0A8" />
        </View>
        {/* Current user marker */}
        <View style={[styles.previewUserMarker, { backgroundColor: colors.cobalt }]}>
          <View style={styles.userMarkerInner} />
        </View>
      </View>
    </View>
  );

  return (
    <View style={[styles.container, { backgroundColor: colors.background }]}>
      {/* Full-Screen MapLibre Navigation Map wrapped in MapErrorBoundary */}
      {MapLibreComponents && !isPreview ? (
        <MapErrorBoundary fallback={renderFallbackMap()}>
          <MapLibreComponents.Map
            style={styles.map}
            mapStyle={styleUrl}
            androidView="texture"
            logo={false}
            attribution={false}
            compassEnabled={false}
            onRegionDidChange={() => setIsFollowing(false)}
          >
            <MapLibreComponents.Camera
              ref={cameraRef}
              initialViewState={{
                center: userLoc
                  ? [userLoc.longitude, userLoc.latitude]
                  : [destination.longitude, destination.latitude],
                zoom: 16.5,
                pitch: 45,
              }}
            />

            {/* Route Polyline */}
            <MapLibreComponents.GeoJSONSource id="navRouteSource" shape={routeGeoJSON}>
              <MapLibreComponents.Layer
                id="navRouteLayer"
                type="line"
                style={{
                  lineColor: colors.cobalt,
                  lineWidth: 6,
                  lineCap: 'round',
                  lineJoin: 'round',
                }}
              />
            </MapLibreComponents.GeoJSONSource>

            {/* User Location Marker */}
            {userLoc && (
              <MapLibreComponents.Marker
                id="navUserMarker"
                lngLat={[userLoc.longitude, userLoc.latitude]}
              >
                <View style={[styles.userMarker, { backgroundColor: colors.cobalt }]}>
                  <View style={styles.userMarkerInner} />
                </View>
              </MapLibreComponents.Marker>
            )}

            {/* Destination Marker */}
            <MapLibreComponents.Marker
              id="navDestMarker"
              lngLat={[destination.longitude, destination.latitude]}
            >
              <View style={styles.destMarker}>
                <AppIcon name="finish-flag" size={24} color={colors.cobalt} />
              </View>
            </MapLibreComponents.Marker>
          </MapLibreComponents.Map>
        </MapErrorBoundary>
      ) : (
        renderFallbackMap()
      )}

      {/* ── Top Turn-by-Turn Instruction Banner ───────────────── */}
      <View
        style={[
          styles.topBannerContainer,
          { top: Platform.OS === 'ios' ? insets.top + 12 : Math.max(insets.top, 24) + 8 },
        ]}
      >
        <View
          style={[
            styles.turnCard,
            {
              backgroundColor: isDark ? 'rgba(15, 22, 49, 0.95)' : 'rgba(255, 255, 255, 0.95)',
              borderColor: colors.line,
            },
          ]}
        >
          {hasArrived ? (
            <View style={styles.arrivedBox}>
              <AppIcon name="sparkles" size={28} color={colors.success} style={{ marginRight: 12 }} />
              <View>
                <Text style={[styles.turnTitle, { color: colors.onBackground }]}>
                  Arrived!
                </Text>
                <Text style={[styles.turnSubtitle, { color: colors.onSurfaceVariant }]}>
                  You have reached {destination.name}
                </Text>
              </View>
            </View>
          ) : (
            <View style={styles.turnContentRow}>
              {/* Maneuver Icon Tile */}
              <View style={[styles.maneuverTile, { backgroundColor: colors.cobalt }]}>
                <AppIcon
                  name={getManeuverIconName(currentStep?.maneuver.type, currentStep?.maneuver.modifier)}
                  size={28}
                  color="#FFFFFF"
                />
              </View>

              {/* Distance and Instruction */}
              <View style={styles.instructionTextBox}>
                <Text style={[styles.distanceToTurnText, { color: colors.onBackground }]}>
                  {isRerouting ? 'Rerouting...' : distToTurnFormatted}
                </Text>
                <Text
                  style={[styles.instructionText, { color: colors.onSurfaceVariant }]}
                  numberOfLines={2}
                >
                  {isRerouting
                    ? 'Finding best path...'
                    : currentStep?.maneuver.instruction || 'Continue on route'}
                </Text>
              </View>
            </View>
          )}

          {/* Next Step Preview */}
          {!hasArrived && nextStep && (
            <View style={[styles.nextStepRow, { borderTopColor: colors.line }]}>
              <Text style={[styles.nextStepLabel, { color: colors.onSurfaceVariant }]}>
                Then: {nextStep.maneuver.instruction}
              </Text>
            </View>
          )}
        </View>
      </View>

      {/* ── Floating Controls (Recenter, Voice, Close) ──────────── */}
      <View
        style={[
          styles.floatingControls,
          { bottom: Math.max(insets.bottom, 16) + 115 },
        ]}
      >
        <TouchableOpacity
          onPress={handleToggleVoice}
          style={[
            styles.floatingButton,
            {
              backgroundColor: isDark ? 'rgba(15, 22, 49, 0.9)' : 'rgba(255, 255, 255, 0.9)',
              borderColor: colors.line,
            },
          ]}
          accessibilityRole="button"
          accessibilityLabel={voiceEnabled ? 'Mute voice' : 'Enable voice'}
        >
          <AppIcon name={voiceEnabled ? 'volume' : 'mute'} size={22} color={colors.onBackground} />
        </TouchableOpacity>

        {!isFollowing && (
          <TouchableOpacity
            onPress={handleRecenter}
            style={[
              styles.floatingButton,
              {
                backgroundColor: colors.cobalt,
                borderColor: colors.cobalt,
              },
            ]}
            accessibilityRole="button"
            accessibilityLabel="Recenter camera"
          >
            <AppIcon name="recenter" size={22} color="#FFFFFF" />
          </TouchableOpacity>
        )}
      </View>

      {/* ── Bottom Navigation HUD Summary ──────────────────────── */}
      <View
        style={[
          styles.bottomHudContainer,
          { bottom: Math.max(insets.bottom, 16) + 8 },
        ]}
      >
        <View
          style={[
            styles.bottomCard,
            {
              backgroundColor: isDark ? 'rgba(15, 22, 49, 0.95)' : 'rgba(255, 255, 255, 0.95)',
              borderColor: colors.line,
            },
          ]}
        >
          <View style={styles.hudMetaRow}>
            <View>
              <Text style={[styles.timeEtaHeading, { color: colors.onBackground }]}>
                {remainingMinutes} min
              </Text>
              <Text style={[styles.metaSublabel, { color: colors.onSurfaceVariant }]}>
                {remainingDistFormatted} · ETA {etaFormatted}
              </Text>
            </View>

            <AppButton
              title="Exit"
              size="sm"
              variant="destructive"
              icon="close"
              onPress={handleEndNavigation}
              accessibilityLabel="End navigation"
            />
          </View>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 99999,
    elevation: 99999,
  },
  map: {
    ...StyleSheet.absoluteFillObject,
  },
  fallbackMap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  previewRoadCanvas: {
    ...StyleSheet.absoluteFillObject,
    overflow: 'hidden',
  },
  previewGridLine: {
    position: 'absolute',
    left: '-20%',
    width: '140%',
    height: 1,
    backgroundColor: 'rgba(255, 255, 255, 0.05)',
  },
  previewRoadRibbon: {
    position: 'absolute',
    top: '20%',
    bottom: '-10%',
    left: '30%',
    width: 140,
    backgroundColor: 'rgba(255, 255, 255, 0.03)',
    transform: [{ rotate: '-12deg' }],
    borderLeftWidth: 1,
    borderRightWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
  },
  previewRouteLine: {
    position: 'absolute',
    top: '22%',
    bottom: '2%',
    left: '46%',
    width: 6,
    borderLeftWidth: 6,
    transform: [{ rotate: '-12deg' }],
  },
  previewDestMarker: {
    position: 'absolute',
    top: '25%',
    left: '52%',
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: '#0A1230',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 2,
    borderColor: '#5CE0A8',
  },
  previewUserMarker: {
    position: 'absolute',
    bottom: '22%',
    left: '42%',
    width: 32,
    height: 32,
    borderRadius: 16,
    borderWidth: 3,
    borderColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 6,
  },
  userMarker: {
    width: 28,
    height: 28,
    borderRadius: 14,
    borderWidth: 3,
    borderColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 6,
    elevation: 4,
  },
  userMarkerInner: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: '#FFFFFF',
  },
  destMarker: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: '#0A1230',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 2,
    borderColor: '#FFFFFF',
  },
  destMarkerIcon: {
    fontSize: 18,
  },
  topBannerContainer: {
    position: 'absolute',
    top: Platform.OS === 'ios' ? 54 : 36,
    left: 20,
    right: 20,
    zIndex: 100,
  },
  turnCard: {
    borderRadius: BorderRadius.sheet,
    padding: 18,
    borderWidth: 1,
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.2,
    shadowRadius: 16,
    elevation: 6,
  },
  turnContentRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  maneuverTile: {
    width: 52,
    height: 52,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 16,
  },
  maneuverIcon: {
    fontSize: 26,
    color: '#FFFFFF',
    fontWeight: '700',
  },
  instructionTextBox: {
    flex: 1,
  },
  distanceToTurnText: {
    fontSize: 28,
    fontWeight: '800',
    letterSpacing: -1,
    marginBottom: 2,
  },
  instructionText: {
    fontSize: 15,
    fontWeight: '600',
    lineHeight: 20,
  },
  nextStepRow: {
    marginTop: 12,
    paddingTop: 10,
    borderTopWidth: 1,
  },
  nextStepLabel: {
    fontSize: 13,
    fontWeight: '500',
  },
  arrivedBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 16,
  },
  arrivedIcon: {
    fontSize: 36,
  },
  turnTitle: {
    fontSize: 22,
    fontWeight: '700',
  },
  turnSubtitle: {
    fontSize: 14,
  },
  floatingControls: {
    position: 'absolute',
    right: 20,
    bottom: 140,
    gap: 12,
    zIndex: 100,
  },
  floatingButton: {
    width: 50,
    height: 50,
    borderRadius: 25,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.15,
    shadowRadius: 8,
    elevation: 4,
  },
  floatingButtonIcon: {
    fontSize: 20,
  },
  bottomHudContainer: {
    position: 'absolute',
    bottom: Platform.OS === 'ios' ? 36 : 24,
    left: 20,
    right: 20,
    zIndex: 100,
  },
  bottomCard: {
    borderRadius: BorderRadius.sheet,
    padding: 20,
    borderWidth: 1,
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.2,
    shadowRadius: 16,
    elevation: 6,
  },
  hudMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  timeEtaHeading: {
    fontSize: 28,
    fontWeight: '800',
    letterSpacing: -1,
  },
  metaSublabel: {
    fontSize: 14,
    fontWeight: '500',
    marginTop: 2,
  },
  endDriveBtn: {
    backgroundColor: '#EF4444',
    paddingVertical: 12,
    paddingHorizontal: 24,
    borderRadius: BorderRadius.pill,
  },
  endDriveText: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '700',
  },
});
