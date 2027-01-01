import React, { useState, useRef, useEffect, useCallback, useMemo, memo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Linking,
  Platform,
  ActivityIndicator,
  Animated,
  Easing,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../utils/theme';
import { followZoom } from '../utils/navGuidance';
import { Typography, Spacing, BorderRadius, Shadows } from '../utils/tokens';
import { DestinationData, ProximityData } from '../context/AppContext';
import { RouteGeometry, RouteOption } from '../services/routingService';
import AppIcon from './AppIcon';
import AppButton from './AppButton';
import MapActionBar, {
  MemoPartnerActionSheet,
  nextMapStyleId,
  attributionColorsForStyle,
} from './MapActionBar';
import { externalMapsUrl } from '../utils/partnerRoute';
import {
  angleDeltaDeg,
  navigateIconRotationDeg,
  screenRotationDeg,
} from '../utils/heading';
import { createTapGuard } from '../utils/tapGuard';
import { routeBadgeLabel } from '../utils/driveScreenFormat';
import { splitMeetRoute } from '../utils/routeSplit';
import {
  deadReckonedPosition,
  easeTowardFix,
  MAX_EXTRAPOLATE_MS,
  MIN_EXTRAPOLATE_SPEED_MPS,
} from '../utils/deadReckoning';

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
  onError: () => void;
}

interface MapErrorBoundaryState {
  hasError: boolean;
}

/** Height of the guidance bar the drive screen draws over the map. */
const NAV_BAR_CLEARANCE = 112;
/** Automatic reload interval while the map cannot load. */
const MAP_RETRY_MS = 30_000;

class MapErrorBoundary extends React.Component<MapErrorBoundaryProps, MapErrorBoundaryState> {
  state: MapErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): MapErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error): void {
    console.warn('[DriveMap] Native map failed to render, using fallback:', error?.message);
    this.props.onError();
  }

  render(): React.ReactNode {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

export type MapFocusTarget = 'destination' | 'partner' | 'user';

/**
 * One group member's map puck (Phase 2). The screen builds these
 * from the roster (offline members already filtered out); DriveMap
 * dead-reckons all of them on ONE shared tick. When `pucks` is
 * absent/empty the legacy singular partner puck renders exactly as
 * before — 2-device drives are pixel-identical.
 */
export interface PuckData {
  id: string;
  name: string;
  /** Member colour (disc + sonar ring). */
  color: string;
  latitude: number;
  longitude: number;
  /** Fix gone quiet (>15s): dimmed, grey ring. */
  stale?: boolean;
  speedMps?: number | null;
  headingDeg?: number | null;
  fixAtMs?: number | null;
  /** Meet target wearing the amber stop badge. */
  isMeetStop?: boolean;
  selected?: boolean;
}

export interface DriveMapProps {
  myLocation: {
    latitude: number;
    longitude: number;
    heading?: number | null;
    speed?: number | null;
    updatedAtMs?: number;
  } | null;
  partnerLocation?: { latitude: number; longitude: number } | null;
  // PR #42: last partner fix motion for dead-reckoned puck display.
  // Display only — camera/routing keep using partnerLocation.
  partnerFixMotion?: {
    speedMps: number | null;
    headingDeg: number | null;
    fixAtMs: number;
  } | null;
  partnerProximity?: ProximityData | null;
  partnerName?: string;
  destination: DestinationData | null;
  heading?: number | null;
  routeGeometry: RouteGeometry | null;
  alternativeRoutes?: RouteOption[];
  selectedRouteId?: string;
  onSelectRoute?: (route: RouteOption) => void;
  focusedTarget?: MapFocusTarget;
  isNavigating?: boolean;
  onRecenterPress?: () => void;
  style?: object;
  // Partner's own route to the shared destination, drawn dashed in
  // mint under the user's solid route when provided.
  partnerRouteGeometry?: RouteGeometry | null;
  // The user's "meet" route — to the partner's current location, or
  // via the partner to the destination when one is set. Drawn solid
  // amber so it reads as "my journey, with a stop" against my blue
  // direct route and their dashed mint one.
  meetRouteGeometry?: RouteGeometry | null;
  meetLegBoundaryIndex?: number | null;
  // True while meet mode routes VIA the partner to a destination:
  // the puck wears an amber stop badge. When the partner IS the
  // destination there is no stop badge (PR #33 badge nit).
  partnerIsMeetStop?: boolean;
  // Partner-sheet row availability (PR #33): rows stay tappable so
  // the handler can explain, but render dimmed when unavailable.
  meetAvailable?: boolean;
  theirsAvailable?: boolean;
  // True when the partner's feed has gone quiet (>15s without a
  // fix): the puck renders dimmed with a muted ring, so a frozen
  // position never masquerades as a live one.
  partnerStale?: boolean;
  // Fired when the partner puck is tapped (the screen opens the
  // partner action sheet: their route / navigate to them).
  onPartnerPress?: () => void;
  // Basemap style override (the screen's style pick). Defaults
  // to the theme-derived style when absent.
  mapStyleUrl?: string | object;
  // Partner action sheet open state, controlled by the screen when
  // the partner puck / partner card must open it; when the
  // controlled props are absent DriveMap holds the state itself.
  partnerSheetOpen?: boolean;
  /** "Live · 1.2 km away", shown in the partner sheet. */
  partnerStatusLine?: string;
  onPartnerSheetOpenChange?: (open: boolean) => void;
  activeMapStyleId?: string;
  onSelectMapStyle?: (id: string) => void;
  /** Cycle to the next basemap style; returns the new id. Falls
   *  back to nextMapStyleId + onSelectMapStyle when absent. */
  onCycleMapStyle?: () => string;
  partnerMapMode?: 'none' | 'theirs' | 'meet';
  // Tap on the partner's dashed route line (theirs view-only:
  // the screen explains instead of switching onto their route).
  onPartnerRoutePress?: () => void;
  onNavigateToPartner?: () => void;
  onTheirRoute?: () => void;
  // Group drives: every member's puck. Tap selects that member
  // (the screen then opens the same partner action sheet, retargeted).
  pucks?: PuckData[];
  onPuckPress?: (participantId: string) => void;
  // Their-route dashed line colour = selected member's colour.
  partnerRouteColor?: string;
}

/**
 * Partner avatar puck: the partner's initial in a mint disc with a soft
 * pulsing sonar ring, so they read as a person you're travelling WITH —
 * not a generic map pin. The pulse is a plain Animated loop local to this
 * tiny component, so it costs the rest of the map nothing.
 */
function PartnerPuck({
  name,
  isDark,
  isMeetStop = false,
  stale = false,
  color,
  selected = false,
}: {
  name?: string;
  isDark: boolean;
  isMeetStop?: boolean;
  stale?: boolean;
  /** Group member colour; absent = legacy mint partner look. */
  color?: string;
  selected?: boolean;
}): React.ReactElement {
  const pulse = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const loop = Animated.loop(
      Animated.timing(pulse, {
        toValue: 1,
        duration: 2200,
        easing: Easing.out(Easing.ease),
        useNativeDriver: true,
      })
    );
    loop.start();
    return () => loop.stop();
  }, [pulse]);

  const initial = (name?.trim()?.charAt(0) || 'P').toUpperCase();
  const ringScale = pulse.interpolate({ inputRange: [0, 1], outputRange: [1, 1.9] });
  const ringOpacity = pulse.interpolate({ inputRange: [0, 1], outputRange: [0.45, 0] });

  return (
    <View
      style={[
        styles.partnerPuckWrap,
        stale && { opacity: 0.55 },
        selected && { transform: [{ scale: 1.18 }] },
      ]}
    >
      <Animated.View
        style={[
          styles.partnerPuckRing,
          {
            // Stale feed: the sonar ring goes grey — the puck is
            // still where the member was last seen, but it no
            // longer pulses with their "live" colour.
            backgroundColor: stale
              ? '#9CA3AF'
              : color ?? (isDark ? '#5CE0A8' : '#10B981'),
            transform: [{ scale: ringScale }],
            opacity: ringOpacity,
          },
        ]}
      />
      <View
        style={[
          styles.partnerPuckDisc,
          {
            backgroundColor: color ?? (isDark ? '#0F4D38' : '#0B3D2C'),
          },
          selected && { borderWidth: 3.5 },
          // Meet mode: an amber ring marks the member as the added
          // stop on the user's route (matching the amber meet line).
          isMeetStop && styles.partnerPuckDiscMeetStop,
        ]}
      >
        <Text style={styles.partnerPuckInitial}>{initial}</Text>
      </View>
      {isMeetStop && (
        <View style={styles.partnerPuckStopBadge}>
          <Text style={styles.partnerPuckStopBadgeText}>1</Text>
        </View>
      )}
    </View>
  );
}

function DriveMapComponent({
  myLocation,
  partnerLocation,
  partnerFixMotion,
  partnerProximity,
  partnerName,
  destination,
  heading,
  routeGeometry,
  alternativeRoutes,
  selectedRouteId,
  onSelectRoute,
  focusedTarget = 'destination',
  isNavigating = false,
  style,
  partnerRouteGeometry,
  meetRouteGeometry,
  meetLegBoundaryIndex,
  partnerIsMeetStop,
  partnerStale,
  onPartnerPress,
  mapStyleUrl,
  partnerSheetOpen,
  partnerStatusLine,
  onPartnerSheetOpenChange,
  activeMapStyleId,
  onSelectMapStyle,
  onCycleMapStyle,
  partnerMapMode,
  onPartnerRoutePress,
  onNavigateToPartner,
  onTheirRoute,
  meetAvailable,
  theirsAvailable,
  pucks,
  onPuckPress,
  partnerRouteColor,
}: DriveMapProps): React.ReactElement {
  const { colors, isDark } = useTheme();
  const insets = useSafeAreaInsets();

  const [mapError, setMapError] = useState<boolean>(!MapLibreComponents);
  const [mapLoaded, setMapLoaded] = useState<boolean>(false);
  // A failed load is retried with a fresh map: by hand from the
  // fallback, and on its own so a dead zone heals hands-free.
  const [mapAttempt, setMapAttempt] = useState(0);
  const [mapCrashed, setMapCrashed] = useState(false);
  const handleMapCrash = useCallback(() => setMapCrashed(true), []);
  const retryMap = useCallback(() => {
    if (!MapLibreComponents) return;
    hasFittedInitialRef.current = false;
    setMapLoaded(false);
    setMapCrashed(false);
    setMapError(false);
    setMapAttempt((n) => n + 1);
  }, []);
  useEffect(() => {
    if (!mapError || !MapLibreComponents) return;
    const timer = setTimeout(retryMap, MAP_RETRY_MS);
    return () => clearTimeout(timer);
  }, [mapError, mapAttempt, retryMap]);
  const cameraRef = useRef<any>(null);
  const hasFittedInitialRef = useRef<boolean>(false);
  const lastTargetRef = useRef<MapFocusTarget>(focusedTarget);
  // True once the user pinch-zooms/pans the map themselves. While set, no
  // automatic camera move may fight them; tapping recenter clears it and
  // restores the default framing.
  const userCameraRef = useRef<boolean>(false);

  // ── Partner puck dead reckoning (PR #42) ─────────────────────
  // Local 4Hz state inside DriveMap only: the puck glides between
  // fixes on weak links without re-rendering the drive screen.
  // Extrapolation caps at 10s; beyond that the puck holds and the
  // existing staleness UI (>15s dim + last-seen) speaks. On a fresh
  // fix the display eases onto it instead of snapping.
  const [partnerDisplayPos, setPartnerDisplayPos] = useState<{
    latitude: number;
    longitude: number;
  } | null>(null);
  const partnerDisplayRef = useRef<typeof partnerDisplayPos>(null);
  partnerDisplayRef.current = partnerDisplayPos;
  useEffect(() => {
    if (!partnerLocation) {
      setPartnerDisplayPos(null);
      return;
    }
    const fix = {
      latitude: partnerLocation.latitude,
      longitude: partnerLocation.longitude,
      speedMps: partnerFixMotion?.speedMps ?? null,
      headingDeg: partnerFixMotion?.headingDeg ?? null,
      fixAtMs: partnerFixMotion?.fixAtMs ?? Date.now(),
    };
    const canExtrapolate =
      fix.speedMps !== null &&
      Number.isFinite(fix.speedMps) &&
      fix.speedMps >= MIN_EXTRAPOLATE_SPEED_MPS &&
      fix.headingDeg !== null &&
      Number.isFinite(fix.headingDeg);
    if (!canExtrapolate) {
      setPartnerDisplayPos({
        latitude: fix.latitude,
        longitude: fix.longitude,
      });
      return;
    }
    let lastFrameAt = Date.now();
    const tick = () => {
      const now = Date.now();
      const target = deadReckonedPosition(fix, now);
      const current = partnerDisplayRef.current;
      const next = current
        ? easeTowardFix(current, target, now - lastFrameAt)
        : target;
      lastFrameAt = now;
      setPartnerDisplayPos(next);
      // Stop ticking once past the cap and settled on the target.
      if (
        now - fix.fixAtMs > MAX_EXTRAPOLATE_MS + 1000 &&
        Math.abs(next.latitude - target.latitude) < 1e-5 &&
        Math.abs(next.longitude - target.longitude) < 1e-5
      ) {
        clearInterval(timer);
      }
    };
    tick();
    const timer = setInterval(tick, 250);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    partnerLocation?.latitude,
    partnerLocation?.longitude,
    partnerFixMotion?.speedMps,
    partnerFixMotion?.headingDeg,
    partnerFixMotion?.fixAtMs,
  ]);
  const partnerMarkerPos = partnerDisplayPos ?? partnerLocation;

  // ── Group puck dead reckoning (Phase 2) ───────────────────────
  // ONE shared 4Hz tick computes every member's display position —
  // never an interval per puck. Same caps/easing as the legacy
  // partner puck; members without motion data render at their fix.
  // Local state inside DriveMap only, so gliding pucks never
  // re-render the drive screen.
  const [puckDisplayPos, setPuckDisplayPos] = useState<
    Record<string, { latitude: number; longitude: number }>
  >({});
  const puckDisplayRef = useRef(puckDisplayPos);
  puckDisplayRef.current = puckDisplayPos;
  const pucksKey = (pucks ?? [])
    .map(
      (puck) =>
        `${puck.id}:${puck.latitude},${puck.longitude},${puck.fixAtMs ?? ''},${puck.speedMps ?? ''},${puck.headingDeg ?? ''}`
    )
    .join('|');
  useEffect(() => {
    if (!pucks || pucks.length === 0) {
      setPuckDisplayPos({});
      return;
    }
    const fixes = pucks.map((puck) => ({
      id: puck.id,
      latitude: puck.latitude,
      longitude: puck.longitude,
      speedMps: puck.speedMps ?? null,
      headingDeg: puck.headingDeg ?? null,
      fixAtMs: puck.fixAtMs ?? Date.now(),
    }));
    const extrapolatable = fixes.filter(
      (fix) =>
        fix.speedMps !== null &&
        Number.isFinite(fix.speedMps) &&
        fix.speedMps >= MIN_EXTRAPOLATE_SPEED_MPS &&
        fix.headingDeg !== null &&
        Number.isFinite(fix.headingDeg)
    );
    if (extrapolatable.length === 0) {
      const raw: Record<string, { latitude: number; longitude: number }> = {};
      for (const fix of fixes) {
        raw[fix.id] = { latitude: fix.latitude, longitude: fix.longitude };
      }
      setPuckDisplayPos(raw);
      return;
    }
    let lastFrameAt = Date.now();
    const tick = () => {
      const now = Date.now();
      const current = puckDisplayRef.current;
      const next: Record<string, { latitude: number; longitude: number }> = {};
      let settled = true;
      for (const fix of fixes) {
        const canExtrapolate = extrapolatable.some((f) => f.id === fix.id);
        if (!canExtrapolate) {
          next[fix.id] = { latitude: fix.latitude, longitude: fix.longitude };
          continue;
        }
        const target = deadReckonedPosition(fix, now);
        const prev = current[fix.id];
        const pos = prev
          ? easeTowardFix(prev, target, now - lastFrameAt)
          : target;
        next[fix.id] = pos;
        if (
          now - fix.fixAtMs <= MAX_EXTRAPOLATE_MS + 1000 ||
          Math.abs(pos.latitude - target.latitude) >= 1e-5 ||
          Math.abs(pos.longitude - target.longitude) >= 1e-5
        ) {
          settled = false;
        }
      }
      lastFrameAt = now;
      setPuckDisplayPos(next);
      if (settled) clearInterval(timer);
    };
    tick();
    const timer = setInterval(tick, 250);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pucksKey]);

  // ── Own puck dead reckoning (navigation only) ─────────────────
  // Navigation fixes land at 1Hz; rendering the puck only at fix
  // positions (and flying the camera in 250ms bursts) made it sit
  // frozen for ~750ms of every second, then hop. Between fixes the
  // puck + follow camera glide along the fix's speed/heading,
  // capped at 2s: past that the puck holds at the capped point and
  // a genuinely dead GPS reads as stopped, never as invented
  // travel. Display only — route progress, remaining distance,
  // off-route and meet logic keep consuming the raw fix in the
  // screen. Overview (not navigating) renders the raw fix exactly.
  const [ownDisplayPos, setOwnDisplayPos] = useState<{
    latitude: number;
    longitude: number;
  } | null>(null);
  const ownDisplayRef = useRef<typeof ownDisplayPos>(null);
  ownDisplayRef.current = ownDisplayPos;
  useEffect(() => {
    if (!myLocation) {
      setOwnDisplayPos(null);
      return;
    }
    const raw = { latitude: myLocation.latitude, longitude: myLocation.longitude };
    const canExtrapolate =
      isNavigating &&
      typeof myLocation.speed === 'number' &&
      Number.isFinite(myLocation.speed) &&
      myLocation.speed >= MIN_EXTRAPOLATE_SPEED_MPS &&
      typeof myLocation.heading === 'number' &&
      Number.isFinite(myLocation.heading);
    if (!canExtrapolate) {
      setOwnDisplayPos(raw);
      return;
    }
    const fix = {
      latitude: raw.latitude,
      longitude: raw.longitude,
      speedMps: myLocation.speed,
      headingDeg: myLocation.heading,
      fixAtMs: myLocation.updatedAtMs ?? Date.now(),
    };
    let lastFrameAt = Date.now();
    const tick = () => {
      const now = Date.now();
      const target = deadReckonedPosition(fix, now, {
        maxExtrapolateMs: 2_000,
        speedDecayFloor: 0.85,
      });
      const current = ownDisplayRef.current;
      const next = current ? easeTowardFix(current, target, now - lastFrameAt) : target;
      lastFrameAt = now;
      setOwnDisplayPos(next);
      if (
        now - fix.fixAtMs > 3_000 &&
        Math.abs(next.latitude - target.latitude) < 1e-5 &&
        Math.abs(next.longitude - target.longitude) < 1e-5
      ) {
        clearInterval(timer);
      }
    };
    tick();
    const timer = setInterval(tick, 250);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    myLocation?.latitude,
    myLocation?.longitude,
    myLocation?.speed,
    myLocation?.heading,
    myLocation?.updatedAtMs,
    isNavigating,
  ]);
  const ownMarkerPos = ownDisplayPos ?? myLocation;
  // Uncontrolled fallback for the partner sheet (screens that
  // don't need to open it from elsewhere, e.g. destination preview).
  const [internalSheetOpen, setInternalSheetOpen] = useState(false);
  const sheetOpen = partnerSheetOpen ?? internalSheetOpen;
  const setSheetOpen = onPartnerSheetOpenChange ?? setInternalSheetOpen;

  const resolvedStyleId = activeMapStyleId ?? (isDark ? 'dark' : 'liberty');
  const handleCycleMapStyle = useCallback((): string => {
    if (onCycleMapStyle) return onCycleMapStyle();
    const next = nextMapStyleId(resolvedStyleId);
    onSelectMapStyle?.(next);
    return next;
  }, [onCycleMapStyle, onSelectMapStyle, resolvedStyleId]);

  // Basemap cross-fade: a brief surface veil softens the hard tile
  // swap when the style cycles. Native-driver opacity only, skipped
  // on first mount, pointer-transparent throughout.
  const styleVeil = useRef(new Animated.Value(0)).current;
  const prevStyleUrlRef = useRef<string | object | null>(null);

  // How far the map itself is turned; markers stay upright, so the
  // puck arrow has to subtract it. Re-renders only per 2 degrees.
  const [mapBearing, setMapBearing] = useState(0);
  const handleRegionChange = useCallback((event: any) => {
    if (event?.nativeEvent?.userInteraction) {
      userCameraRef.current = true;
    }
    const bearing = event?.nativeEvent?.bearing;
    if (typeof bearing === 'number' && Number.isFinite(bearing)) {
      setMapBearing((prev) =>
        Math.abs(angleDeltaDeg(prev, bearing)) >= 2 ? bearing : prev
      );
    }
  }, []);

  // null = facing is unknown right now: a plain dot, never the GPS
  // course from before I stopped. Only a caller that passes no
  // heading at all gets the course.
  const effectiveHeading: number | null =
    heading !== undefined ? heading : (myLocation as any)?.heading ?? null;
  const puckRotation =
    effectiveHeading !== null && Number.isFinite(effectiveHeading)
      ? screenRotationDeg(effectiveHeading, mapBearing)
      : null;

  const styleUrl =
    mapStyleUrl ??
    (isDark
      ? 'https://tiles.openfreemap.org/styles/dark'
      : 'https://tiles.openfreemap.org/styles/liberty');

  useEffect(() => {
    if (prevStyleUrlRef.current === null) {
      prevStyleUrlRef.current = styleUrl;
      return;
    }
    if (prevStyleUrlRef.current === styleUrl) return;
    prevStyleUrlRef.current = styleUrl;
    styleVeil.stopAnimation();
    Animated.sequence([
      Animated.timing(styleVeil, { toValue: 0.55, duration: 110, useNativeDriver: true }),
      Animated.timing(styleVeil, { toValue: 0, duration: 320, useNativeDriver: true }),
    ]).start();
  }, [styleUrl, styleVeil]);

  // ── Open external navigation ──────────────────────────────────
  // Journey-aware (PR #33, audit D11): in meet mode the partner
  // rides as a rounded waypoint (or rounded destination); the
  // partner's exact coordinates never enter the URL.
  // PR-4: pure guard (no busy state) so guarding these taps never
  // re-renders the map. External maps gets a long window (app
  // switch); recenter matches the camera flight.
  const mapTapGuardRef = useRef(createTapGuard());
  const openExternalMaps = useCallback(() => {
    if (!mapTapGuardRef.current.tryAcquire('external-maps', Date.now(), 1500)) return;
    const url = externalMapsUrl({
      platform: Platform.OS,
      mode: partnerMapMode ?? 'none',
      destination,
      partnerLocation: partnerLocation ?? null,
    });
    if (!url) return;
    Linking.openURL(url).catch((err) => {
      console.warn('[maps] could not open external navigation:', err);
    });
  }, [partnerMapMode, destination, partnerLocation]);

  // ── Recenter Camera ──────────────────────────────────────────
  // Restores the default view (overview: fit the whole journey; navigation:
  // follow the user) and hands the camera back to automatic framing.
  const recenterCamera = useCallback(() => {
    userCameraRef.current = false;
    const cam = cameraRef.current;
    if (!cam) return;

    if (isNavigating && myLocation) {
      if (typeof cam.flyTo === 'function') {
        cam.flyTo({
          center: [myLocation.longitude, myLocation.latitude],
          zoom: followZoom(myLocation.speed, lastNavCamRef.current?.zoom ?? null),
          pitch: 50,
          bearing: effectiveHeading ?? lastNavCamRef.current?.bearing ?? 0,
          duration: 700,
        });
      } else if (typeof cam.setCamera === 'function') {
        cam.setCamera({
          centerCoordinate: [myLocation.longitude, myLocation.latitude],
          zoomLevel: followZoom(myLocation.speed, lastNavCamRef.current?.zoom ?? null),
          pitch: 50,
          heading: effectiveHeading ?? lastNavCamRef.current?.bearing ?? 0,
          animationDuration: 700,
        });
      }
      return;
    }

    // Collect active coordinates
    const points: [number, number][] = [];

    if (myLocation) {
      points.push([myLocation.longitude, myLocation.latitude]);
    }

    // In meet/theirs the frame must contain me + partner (+ the
    // destination when the journey goes via/to it) — entering meet
    // used to leave the partner and amber line off-screen (D10).
    if (partnerMapMode === 'meet' || partnerMapMode === 'theirs') {
      if (partnerLocation) points.push([partnerLocation.longitude, partnerLocation.latitude]);
      if (destination) points.push([destination.lng, destination.lat]);
    } else if (focusedTarget === 'partner' && partnerLocation) {
      points.push([partnerLocation.longitude, partnerLocation.latitude]);
    } else if (focusedTarget === 'destination' && destination) {
      points.push([destination.lng, destination.lat]);
    } else {
      if (destination) points.push([destination.lng, destination.lat]);
      if (partnerLocation) points.push([partnerLocation.longitude, partnerLocation.latitude]);
      // Group overview fits everyone (recenter/initial only — the
      // camera never chases pucks per tick).
      for (const puck of pucks ?? []) {
        points.push([puck.longitude, puck.latitude]);
      }
    }

    // Include sampled route coordinates so curved routes stay inside
    // the viewport — including the active partner overlay geometry.
    const overlayCoords =
      partnerMapMode === 'meet'
        ? meetRouteGeometry?.coordinates
        : partnerMapMode === 'theirs'
          ? partnerRouteGeometry?.coordinates
          : undefined;
    for (const activeCoords of [routeGeometry?.coordinates, overlayCoords]) {
      if (activeCoords && activeCoords.length > 2) {
        const step = Math.max(1, Math.floor(activeCoords.length / 20));
        for (let i = 0; i < activeCoords.length; i += step) {
          points.push(activeCoords[i]);
        }
      }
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
        // Right side clears the map buttons (68dp) plus half a puck.
        padding: { top: 68, right: 96, bottom: 96, left: 64 },
        duration: 800,
      });
    }
  }, [myLocation, partnerLocation, destination, focusedTarget, isNavigating, effectiveHeading, routeGeometry, partnerMapMode, meetRouteGeometry, partnerRouteGeometry, pucks]);

  // Tap entry point: cooldown-guarded. Internal auto-fit effects
  // call recenterCamera directly — a tap guard must never block a
  // destination/mode refit that lands inside the tap window.
  const handleRecenter = useCallback(() => {
    if (!mapTapGuardRef.current.tryAcquire('map-recenter', Date.now(), 350)) return;
    recenterCamera();
  }, [recenterCamera]);

  const wasNavigatingRef = useRef(isNavigating);
  const lastNavCamRef = useRef<{
    lat: number;
    lng: number;
    bearing: number;
    zoom: number;
  } | null>(null);

  // Mode transitions only: entering navigation hands the camera to the follow
  // effect below; leaving navigation resets pitch/bearing and refits the
  // overview. This effect must NOT run per GPS tick — previously it re-fit
  // the whole route every few seconds, so any pinch-zoom the user made was
  // immediately undone and zooming in to inspect a route was impossible.
  const hasMyLocation = !!myLocation;
  useEffect(() => {
    // Entering navigation hands the camera to follow IMMEDIATELY,
    // even before the first fix / map load: previously this effect
    // bailed when myLocation was null and never re-ran (myLocation
    // was not a dependency), so an earlier overview pan left
    // userCameraRef set and follow stayed dead for the whole drive
    // until a manual recenter tap.
    if (isNavigating && !wasNavigatingRef.current) {
      wasNavigatingRef.current = true;
      userCameraRef.current = false;
      lastNavCamRef.current = null;
    }
    if (!mapLoaded || !myLocation) return;
    const cam = cameraRef.current;
    if (!cam) return;

    if (isNavigating) {
      wasNavigatingRef.current = true;
      userCameraRef.current = false;
    } else if (wasNavigatingRef.current) {
      wasNavigatingRef.current = false;
      userCameraRef.current = false;
      // Reset 3D pitch & bearing cleanly first, then refit overview after LayoutAnimation settles
      if (typeof cam.setCamera === 'function') {
        cam.setCamera({ pitch: 0, heading: 0, animationDuration: 250 });
      } else if (typeof cam.easeTo === 'function') {
        cam.easeTo({ pitch: 0, bearing: 0, duration: 250 });
      }
      recenterCamera();
      const timer = setTimeout(() => {
        if (typeof cam.setCamera === 'function') {
          cam.setCamera({ pitch: 0, heading: 0, animationDuration: 200 });
        }
        recenterCamera();
      }, 220);
      return () => clearTimeout(timer);
    }
  }, [isNavigating, mapLoaded, hasMyLocation]); // eslint-disable-line react-hooks/exhaustive-deps

  // Navigation follow: keep the camera on the user while navigating, unless
  // the user has grabbed the camera themselves (pinch/pan). Tapping the
  // recenter button clears that and follow resumes.
  // The animation is SHORT (250ms at a 1s fix cadence) and tiny movements
  // are skipped entirely — an 800ms flight restarted every second never
  // completed and made the map feel like it was permanently stuttering.
  useEffect(() => {
    if (!mapLoaded || !ownMarkerPos || !isNavigating) return;
    if (userCameraRef.current) return;
    const cam = cameraRef.current;
    if (!cam) return;
    const last = lastNavCamRef.current;
    // Facing lost for a moment: keep the map as it is turned.
    const bearing = effectiveHeading ?? last?.bearing ?? 0;
    const zoom = followZoom(myLocation?.speed, last?.zoom ?? null);
    if (last) {
      const dLat = (ownMarkerPos.latitude - last.lat) * 110540;
      const dLng =
        (ownMarkerPos.longitude - last.lng) *
        111320 *
        Math.cos(ownMarkerPos.latitude * (Math.PI / 180));
      const movedMeters = Math.sqrt(dLat * dLat + dLng * dLng);
      let bearingDelta = Math.abs(bearing - last.bearing) % 360;
      if (bearingDelta > 180) bearingDelta = 360 - bearingDelta;
      // Fine enough that no frame of the 4 Hz glide is skipped at town
      // speed (3 m was: the map moved, waited, moved).
      if (movedMeters < 0.75 && bearingDelta < 2 && zoom === last.zoom) return;
    }
    lastNavCamRef.current = { lat: ownMarkerPos.latitude, lng: ownMarkerPos.longitude, bearing, zoom };
    // Constant speed between frames: easing in and out four times a
    // second is felt as a pulse.
    if (typeof cam.easeTo === 'function') {
      cam.easeTo({
        center: [ownMarkerPos.longitude, ownMarkerPos.latitude],
        zoom,
        pitch: 50,
        bearing,
        duration: 270,
        easing: 'linear',
      });
    } else if (typeof cam.setCamera === 'function') {
      cam.setCamera({
        centerCoordinate: [ownMarkerPos.longitude, ownMarkerPos.latitude],
        zoomLevel: zoom,
        pitch: 50,
        heading: bearing,
        animationDuration: 250,
      });
    }
  }, [isNavigating, mapLoaded, ownMarkerPos, effectiveHeading]);

  // Initial fit when map first finishes loading
  useEffect(() => {
    if (mapLoaded && !hasFittedInitialRef.current && myLocation) {
      hasFittedInitialRef.current = true;
      recenterCamera();
    }
  }, [mapLoaded, myLocation, recenterCamera]);

  // Focus when focusedTarget changes (unless the user is inspecting the map)
  useEffect(() => {
    if (mapLoaded && lastTargetRef.current !== focusedTarget) {
      lastTargetRef.current = focusedTarget;
      if (!userCameraRef.current) {
        recenterCamera();
      }
    }
  }, [focusedTarget, mapLoaded, recenterCamera]);

  // Entering meet/theirs frames the whole partner journey (D10),
  // unless navigating (follow-cam owns it) or the user grabbed the
  // camera themselves.
  const lastPartnerModeRef = useRef(partnerMapMode);
  useEffect(() => {
    const changed = lastPartnerModeRef.current !== partnerMapMode;
    lastPartnerModeRef.current = partnerMapMode;
    if (
      changed &&
      (partnerMapMode === 'meet' || partnerMapMode === 'theirs') &&
      mapLoaded &&
      !isNavigating &&
      !userCameraRef.current
    ) {
      recenterCamera();
    }
  }, [partnerMapMode, mapLoaded, isNavigating, recenterCamera]);

  // A new destination means a new journey: refit the overview framing even
  // if the user had been inspecting the map.
  const lastDestinationKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const key = destination ? `${destination.lat},${destination.lng}` : null;
    const changed = lastDestinationKeyRef.current !== key;
    lastDestinationKeyRef.current = key;
    if (changed && key && mapLoaded && !isNavigating && hasFittedInitialRef.current) {
      recenterCamera();
    }
  }, [destination, mapLoaded, isNavigating, recenterCamera]);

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

  // Prepare GeoJSON for the partner's route line (dashed mint, drawn
  // before the main route so the user's solid route stays on top).
  const partnerRouteGeoJSON = useMemo(() => {
    if (
      !partnerRouteGeometry ||
      !partnerRouteGeometry.coordinates ||
      partnerRouteGeometry.coordinates.length < 2
    ) {
      return null;
    }
    return {
      type: 'Feature' as const,
      geometry: partnerRouteGeometry,
      properties: {},
    };
  }, [partnerRouteGeometry]);

  // Meet route legs (PR #40): only the leg TO the partner is
  // amber; the leg after the partner (partner → destination, via
  // mode) keeps the default route blue. Navigate-to-partner has
  // no second leg — the partner is the destination. Split at the
  // projection of the partner onto the polyline so both legs
  // share the seam vertex (no gap/flicker as they move).
  const lastMeetSeamIndexRef = useRef<number | null>(null);
  const meetLegs = useMemo(() => {
    if (
      !meetRouteGeometry ||
      !meetRouteGeometry.coordinates ||
      meetRouteGeometry.coordinates.length < 2
    ) {
      return { toPartner: null, afterPartner: null, connector: null };
    }
    if (!partnerIsMeetStop || !partnerLocation) {
      // Navigate-to-partner: whole amber leg + connector to puck if
      // route end (rounded/snapped) sits away from exact puck.
      const coords = meetRouteGeometry.coordinates as [number, number][];
      const end = coords[coords.length - 1];
      const gap = partnerLocation ? Math.hypot((partnerLocation.longitude-end[0])*111320*Math.cos(end[1]*Math.PI/180),(partnerLocation.latitude-end[1])*110540) : 0;
      return {
        toPartner: { type: 'Feature' as const, geometry: meetRouteGeometry, properties: {} },
        afterPartner: null,
        connector: partnerLocation && gap > 25 ? { type:'Feature' as const, geometry:{type:'LineString' as const, coordinates:[end,[partnerLocation.longitude,partnerLocation.latitude]] as [number,number][]}, properties:{} } : null,
      };
    }
    const legs = splitMeetRoute(
      meetRouteGeometry.coordinates as [number, number][],
      partnerLocation,
      meetLegBoundaryIndex ?? null,
      lastMeetSeamIndexRef.current
    );
    if (legs.seamIndex != null) lastMeetSeamIndexRef.current = legs.seamIndex;
    const feature = (coords: [number, number][] | null) =>
      coords
        ? {
            type: 'Feature' as const,
            geometry: { type: 'LineString' as const, coordinates: coords },
            properties: {},
          }
        : null;
    return {
      toPartner: feature(legs.toWaypoint) ?? {
        type: 'Feature' as const,
        geometry: meetRouteGeometry,
        properties: {},
      },
      afterPartner: feature(legs.afterWaypoint),
      connector: feature(legs.connector),
    };
  }, [meetRouteGeometry, meetLegBoundaryIndex, partnerIsMeetStop, partnerLocation]);
  const meetRouteGeoJSON = meetLegs.toPartner;

  // Prepare GeoJSON for alternative road-route options.
  // ALL alternatives get a permanently mounted native source; the selected
  // one is hidden via layer visibility (see render). Previously the selected
  // route's source was filtered OUT, so every selection change unmounted one
  // native source/layer set and mounted another in the same commit — the
  // fragile MapLibre operation behind the route-change crash. Visibility
  // toggles are cheap paint/layout updates and cannot collide natively.
  const alternativeGeoJSONs = useMemo(() => {
    if (!alternativeRoutes || alternativeRoutes.length <= 1) return [];
    return alternativeRoutes
      .filter((r) => r.geometry?.coordinates && r.geometry.coordinates.length >= 2)
      .map((r) => ({
        id: r.id,
        feature: {
          type: 'Feature' as const,
          geometry: r.geometry,
          properties: {},
        },
      }));
  }, [alternativeRoutes]);

  // Choose non-overlapping anchor coordinates for each route badge so close routes never stack pills
  const routeBadgeCoords = useMemo(() => {
    const map: Record<string, [number, number]> = {};
    if (!alternativeRoutes || alternativeRoutes.length <= 1) return map;

    const placed: [number, number][] = [];
    const anchorRefs: [number, number][] = [];
    if (myLocation) anchorRefs.push([myLocation.longitude, myLocation.latitude]);
    if (destination) anchorRefs.push([destination.lng, destination.lat]);

    const distSqMeters = (a: [number, number], b: [number, number]) => {
      const cosLat = Math.cos(((a[1] + b[1]) / 2) * (Math.PI / 180));
      const dx = (a[0] - b[0]) * 111320 * cosLat;
      const dy = (a[1] - b[1]) * 110540;
      return dx * dx + dy * dy;
    };

    // Badge placement is deliberately INDEPENDENT of the current selection:
    // re-placing every badge marker in the same commit as a selection change
    // was part of the native churn behind the route-change crash. Primary
    // route first (cleanest midpoint), then alternatives spread out — and
    // positions only change when the routes themselves change.
    const ordered = [...alternativeRoutes].sort((a, b) => {
      const aSel = a.isPrimary ? 0 : 1;
      const bSel = b.isPrimary ? 0 : 1;
      return aSel - bSel;
    });

    const candidateFractions = [0.5, 0.35, 0.65, 0.25, 0.75, 0.42, 0.58];

    ordered.forEach((route, orderIdx) => {
      const coords = route.geometry?.coordinates;
      if (!coords || coords.length < 2) return;

      if (orderIdx === 0) {
        const pt = coords[Math.floor(coords.length * 0.5)];
        map[route.id] = pt;
        placed.push(pt);
        return;
      }

      let bestPt = coords[Math.floor(coords.length * 0.35)];
      let bestScore = -1;

      candidateFractions.forEach((frac) => {
        const pt = coords[Math.min(coords.length - 1, Math.max(0, Math.floor(coords.length * frac)))];
        let minPlacedDist = Infinity;
        placed.forEach((p) => {
          minPlacedDist = Math.min(minPlacedDist, distSqMeters(pt, p));
        });
        let minEndDist = Infinity;
        anchorRefs.forEach((p) => {
          minEndDist = Math.min(minEndDist, distSqMeters(pt, p));
        });
        const score = Math.min(minPlacedDist, minEndDist * 0.8);
        if (score > bestScore) {
          bestScore = score;
          bestPt = pt;
        }
      });

      map[route.id] = bestPt;
      placed.push(bestPt);
    });

    return map;
  }, [alternativeRoutes, myLocation, destination]);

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
          <AppIcon name="map" size={28} color={colors.primary} />
        </View>
        <Text style={[styles.fallbackTitle, { color: colors.onSurface }]}>
          Live Navigation Map
        </Text>
        <Text style={[styles.fallbackSubtitle, { color: colors.onSurfaceVariant }]}>
          {mapError || mapCrashed
            ? 'The map could not load. Check your connection.'
            : myLocation
            ? 'Interactive map initializing...'
            : 'Acquiring GPS fix for live map...'}
        </Text>

        <AppButton
          title="Open in Google Maps"
          size="md"
          variant="primary"
          icon="navigate"
          disabled={!destination && !partnerLocation}
          onPress={openExternalMaps}
          accessibilityLabel="Open in Google Maps"
          style={{ marginTop: Spacing.md }}
        />
        {MapLibreComponents && (mapError || mapCrashed) ? (
          <AppButton
            title="Try again"
            size="md"
            variant="secondary"
            onPress={retryMap}
            accessibilityLabel="Try loading the map again"
            style={{ marginTop: Spacing.sm }}
          />
        ) : null}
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
      <MapErrorBoundary key={mapAttempt} fallback={renderFallback()} onError={handleMapCrash}>
        <Map
          style={styles.map}
          mapStyle={styleUrl}
          androidView="texture"
          logo={false}
          attribution={false}
          compass={false}
          compassEnabled={false}
          onRegionWillChange={handleRegionChange}
          onRegionIsChanging={handleRegionChange}
          onRegionDidChange={handleRegionChange}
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
            minZoom={3}
            maxZoom={19}
            initialViewState={{
              center: initialCenter,
              zoom: 13.5,
            }}
          />

          {/* User Directional Navigation Marker */}
          {myLocation && ownMarkerPos && (
            <Marker
              id="user-location-marker"
              lngLat={[ownMarkerPos.longitude, ownMarkerPos.latitude]}
            >
              <View style={styles.navPuckContainer}>
                <View
                  style={[
                    styles.navPuckHalo,
                    {
                      backgroundColor: isDark
                        ? 'rgba(77, 116, 255, 0.2)'
                        : 'rgba(27, 70, 245, 0.15)',
                    },
                  ]}
                />
                {isNavigating && puckRotation !== null ? (
                  <View
                    style={[
                      styles.nav3DPuck,
                      {
                        backgroundColor: colors.cobalt,
                        transform: [
                          { rotate: `${navigateIconRotationDeg(puckRotation)}deg` },
                        ],
                      },
                    ]}
                  >
                    <AppIcon name="navigate" size={20} color="#FFFFFF" />
                  </View>
                ) : puckRotation !== null ? (
                  <View
                    style={[
                      styles.navPuckHeading,
                      {
                        backgroundColor: colors.cobalt,
                        transform: [{ rotate: `${puckRotation}deg` }],
                      },
                    ]}
                  >
                    <View style={styles.navPuckTip} />
                  </View>
                ) : (
                  <View style={[styles.navPuckDot, { backgroundColor: colors.cobalt }]}>
                    <View style={styles.navPuckInner} />
                  </View>
                )}
              </View>
            </Marker>
          )}

          {/* Group member pucks (Phase 2): one coloured avatar puck
              per member, selected drawn last (on top when members
              overlap). Tap selects that member and opens their
              action sheet. */}
          {pucks && pucks.length > 0
            ? [...pucks]
                .sort(
                  (a, b) =>
                    Number(a.selected ?? false) - Number(b.selected ?? false)
                )
                .map((puck) => {
                  const pos = puckDisplayPos[puck.id] ?? puck;
                  return (
                    <Marker
                      key={`puck-${puck.id}`}
                      id={`puck-${puck.id}`}
                      lngLat={[pos.longitude, pos.latitude]}
                    >
                      <TouchableOpacity
                        onPress={() => onPuckPress?.(puck.id)}
                        activeOpacity={0.85}
                        hitSlop={{ top: 14, bottom: 14, left: 14, right: 14 }}
                        accessibilityRole="button"
                        accessibilityLabel={`Options for ${puck.name}: their route, or navigate to them`}
                      >
                        <PartnerPuck
                          name={puck.name}
                          isDark={isDark}
                          isMeetStop={puck.isMeetStop}
                          stale={puck.stale}
                          color={puck.color}
                          selected={puck.selected}
                        />
                      </TouchableOpacity>
                    </Marker>
                  );
                })
            : partnerLocation && partnerMarkerPos && (
                <Marker
                  id="partner-location-marker"
                  lngLat={[partnerMarkerPos.longitude, partnerMarkerPos.latitude]}
                >
                  <TouchableOpacity
                    onPress={onPartnerPress}
                    activeOpacity={0.85}
                    hitSlop={{ top: 14, bottom: 14, left: 14, right: 14 }}
                    accessibilityRole="button"
                    accessibilityLabel={`Options for ${partnerName || 'partner'}: their route, or navigate to them`}
                  >
                    <PartnerPuck name={partnerName} isDark={isDark} isMeetStop={partnerIsMeetStop} stale={partnerStale} />
                  </TouchableOpacity>
                </Marker>
              )}

          {/* Destination Marker */}
          {destination && (
            <Marker
              id="destination-location-marker"
              lngLat={[destination.lng, destination.lat]}
            >
              <View style={[styles.destMarkerPill, { backgroundColor: colors.cobalt }]}>
                <AppIcon name="finish-flag" size={16} color="#FFFFFF" />
              </View>
            </Marker>
          )}

          {/* Alternative Routes Lines (Solid Slate Gray, matching Google Maps).
              Sources stay mounted for every alternative; the selected route's
              layers are hidden by visibility (the main source draws it). */}
          {alternativeGeoJSONs.map((alt) => {
            const matchingRoute = alternativeRoutes?.find((r) => r.id === alt.id);
            const activeRouteId =
              selectedRouteId || alternativeRoutes?.find((r) => r.isPrimary)?.id;
            const isAltSelected = alt.id === activeRouteId;
            const altVisibility = isAltSelected ? 'none' : 'visible';
            return (
              <GeoJSONSource
                key={alt.id}
                id={`alt-route-source-${alt.id}`}
                data={alt.feature}
                onPress={() => {
                  if (!isAltSelected && matchingRoute && onSelectRoute) {
                    onSelectRoute(matchingRoute);
                  }
                }}
              >
                {/* Wide invisible line casing for finger tap hit-testing on the route */}
                <Layer
                  id={`alt-route-hit-${alt.id}`}
                  type="line"
                  layout={{ visibility: altVisibility }}
                  paint={{
                    'line-color': '#000000',
                    'line-width': 44,
                    'line-opacity': 0.001,
                  }}
                  onPress={() => {
                    if (!isAltSelected && matchingRoute && onSelectRoute) {
                      onSelectRoute(matchingRoute);
                    }
                  }}
                />
                <Layer
                  id={`alt-route-line-${alt.id}`}
                  type="line"
                  layout={{ visibility: altVisibility }}
                  paint={{
                    'line-color': isDark ? '#64748B' : '#94A3B8',
                    'line-width': 5,
                    'line-opacity': 0.75,
                    'line-cap': 'round',
                    'line-join': 'round',
                  }}
                  onPress={() => {
                    if (!isAltSelected && matchingRoute && onSelectRoute) {
                      onSelectRoute(matchingRoute);
                    }
                  }}
                />
              </GeoJSONSource>
            );
          })}

          {/* Partner's Route Line (dashed mint — reads as "theirs"
              against the user's solid route below) */}
          {partnerRouteGeoJSON && (
            <GeoJSONSource
              id="partner-route-source"
              data={partnerRouteGeoJSON}
              onPress={onPartnerRoutePress}
            >
              {/* Wide invisible casing for finger tap hit-testing;
                  the tap is inert (view-only toast), never a switch. */}
              <Layer
                id="partner-route-hit"
                type="line"
                paint={{
                  'line-color': '#000000',
                  'line-width': 28,
                  'line-opacity': 0.001,
                }}
                onPress={onPartnerRoutePress}
              />
              <Layer
                id="partner-route-line-casing"
                type="line"
                paint={{
                  'line-color': isDark ? '#0A1E4A' : '#FFFFFF',
                  'line-width': 7,
                  'line-opacity': 0.85,
                  'line-cap': 'round',
                  'line-join': 'round',
                }}
              />
              <Layer
                id="partner-route-line"
                type="line"
                paint={{
                  'line-color': partnerRouteColor ?? '#2DD4A7',
                  'line-width': 5,
                  'line-opacity': 1.0,
                  'line-dasharray': [1.5, 1.5],
                  'line-cap': 'round',
                  'line-join': 'round',
                }}
              />
            </GeoJSONSource>
          )}

          {/* Meet Route Line (solid amber — my route with the partner
              as an added stop, or straight to them when no destination
              is set) */}
          {meetRouteGeoJSON && (
            <GeoJSONSource id="meet-route-source" data={meetRouteGeoJSON}>
              <Layer
                id="meet-route-line-casing"
                type="line"
                paint={{
                  'line-color': isDark ? '#0A1E4A' : '#FFFFFF',
                  'line-width': 7,
                  'line-opacity': 0.85,
                  'line-cap': 'round',
                  'line-join': 'round',
                }}
              />
              <Layer
                id="meet-route-line"
                type="line"
                paint={{
                  'line-color': '#F59E0B',
                  'line-width': 5,
                  'line-opacity': 1.0,
                  'line-cap': 'round',
                  'line-join': 'round',
                }}
              />
            </GeoJSONSource>
          )}

          {/* Via-partner second leg (partner → destination): default
              route blue, same casing/width as the main route. */}
          {meetLegs.afterPartner && (
            <GeoJSONSource id="meet-route-after-source" data={meetLegs.afterPartner}>
              <Layer
                id="meet-route-after-line-casing"
                type="line"
                paint={{
                  'line-color': isDark ? '#0A1E4A' : '#FFFFFF',
                  'line-width': 7.5,
                  'line-opacity': 0.85,
                  'line-cap': 'round',
                  'line-join': 'round',
                }}
              />
              <Layer
                id="meet-route-after-line"
                type="line"
                paint={{
                  'line-color': colors.primary,
                  'line-width': 5.5,
                  'line-opacity': 1.0,
                  'line-cap': 'round',
                  'line-join': 'round',
                }}
              />
            </GeoJSONSource>
          )}

          {meetLegs.connector && (
            <GeoJSONSource id="meet-connector-source" data={meetLegs.connector}>
              <Layer id="meet-connector-line" type="line" paint={{ 'line-color': '#F59E0B', 'line-width': 3, 'line-opacity': 0.9, 'line-dasharray': [1.2, 1.2], 'line-cap': 'round' }} />
            </GeoJSONSource>
          )}
          {/* Road-Following Route Line (Vibrant Blue, Selected Route) */}
          {routeGeoJSON && (
            <GeoJSONSource id="road-route-source" data={routeGeoJSON}>
              <Layer
                id="road-route-line-casing"
                type="line"
                paint={{
                  'line-color': isDark ? '#0A1E4A' : '#FFFFFF',
                  'line-width': 7.5,
                  'line-opacity': 0.85,
                  'line-cap': 'round',
                  'line-join': 'round',
                }}
              />
              <Layer
                id="road-route-line"
                type="line"
                paint={{
                  'line-color': colors.primary,
                  'line-width': 5.5,
                  'line-opacity': 1.0,
                  'line-cap': 'round',
                  'line-join': 'round',
                }}
              />
            </GeoJSONSource>
          )}

          {/* Interactive Badges on Map for Routes (Image 2) */}
          {alternativeRoutes && alternativeRoutes.length > 1 && alternativeRoutes.map((route) => {
            const isSelected = selectedRouteId
              ? route.id === selectedRouteId
              : route.isPrimary;
            const coords = route.geometry?.coordinates;
            if (!coords || coords.length < 2) return null;
            const badgeCoord = routeBadgeCoords[route.id] || coords[Math.floor(coords.length / 2)];
            const badgeLabel = routeBadgeLabel(route, isSelected);

            return (
              <Marker key={`route-badge-${route.id}`} id={`route-badge-${route.id}`} lngLat={badgeCoord}>
                <TouchableOpacity
                  onPress={() => onSelectRoute?.(route)}
                  activeOpacity={0.8}
                  hitSlop={{ top: 14, bottom: 14, left: 14, right: 14 }}
                  accessibilityRole="button"
                  accessibilityState={{ selected: isSelected }}
                  accessibilityLabel={
                    isSelected
                      ? `Selected route, ${badgeLabel}`
                      : `Select route, ${routeBadgeLabel(route, true)}`
                  }
                  style={[
                    styles.mapRouteBadge,
                    isSelected ? styles.mapRouteBadgeActive : styles.mapRouteBadgeInactive,
                    {
                      backgroundColor: isSelected
                        ? colors.cobalt
                        : isDark
                        ? 'rgba(30, 41, 59, 0.94)'
                        : 'rgba(255, 255, 255, 0.96)',
                      borderColor: isSelected ? '#FFFFFF' : colors.line,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.mapRouteBadgeText,
                      { color: isSelected ? '#FFFFFF' : colors.onSurface },
                    ]}
                  >
                    {badgeLabel}
                  </Text>
                </TouchableOpacity>
              </Marker>
            );
          })}
        </Map>

        {/* Navigation-mode recenter (unchanged) */}
        {isNavigating && (
          // In Navigation mode: Single Recenter / Compass button cleanly placed below the green banner
          <TouchableOpacity
            style={[
              styles.navRecenterFloatingBtn,
              {
                top: Math.max(insets?.top || 0, 24) + 120,
                backgroundColor: isDark
                  ? 'rgba(15, 23, 42, 0.92)'
                  : 'rgba(255, 255, 255, 0.94)',
                borderColor: colors.line,
              },
            ]}
            onPress={handleRecenter}
            accessibilityRole="button"
            accessibilityLabel="Recenter navigation heading"
            activeOpacity={0.8}
          >
            <AppIcon name="recenter" size={20} color={colors.onSurface} />
          </TouchableOpacity>
        )}

        {/* Basemap cross-fade veil (style cycle only). */}
        <Animated.View
          pointerEvents="none"
          style={[
            StyleSheet.absoluteFill,
            {
              backgroundColor: isDark ? '#0B1220' : '#F5F1E4',
              opacity: styleVeil,
              zIndex: 39,
            },
          ]}
        />

        {/* Map action bar (Design A1, overview only): one vertical
            pill, three buttons — layers cycles the basemap style,
            external maps, recenter. Partner actions live in the
            sheet below, opened from the partner puck/card. Hidden
            in navigation, where the recenter button above stays. */}
        {!isNavigating && (
          <MapActionBar
            activeMapStyleId={resolvedStyleId}
            onCycleMapStyle={handleCycleMapStyle}
            onRecenter={handleRecenter}
            onOpenExternalMaps={destination || partnerLocation ? openExternalMaps : null}
          />
        )}
        {!isNavigating && onNavigateToPartner && onTheirRoute && (
          <MemoPartnerActionSheet
            open={sheetOpen}
            onClose={() => setSheetOpen(false)}
            partnerName={partnerName}
            statusLine={partnerStatusLine}
            partnerMapMode={partnerMapMode}
            meetAvailable={meetAvailable}
            theirsAvailable={theirsAvailable}
            onNavigateToPartner={onNavigateToPartner}
            onTheirRoute={onTheirRoute}
          />
        )}

        {/* Map attribution — licence requirement, never remove.
            Colours follow the basemap style so it stays readable
            (and quiet) on Dark/Light/Mono/Bright alike. */}
        <View
            style={[
              styles.attributionContainer,
              // Fullscreen guidance covers the bottom edge with its own
              // bar; the credit sits just above it.
              isNavigating && { bottom: insets.bottom + NAV_BAR_CLEARANCE },
              { backgroundColor: attributionColorsForStyle(resolvedStyleId).backgroundColor },
            ]}
            pointerEvents="none"
          >
            <Text
              style={[
                styles.attributionText,
                { color: attributionColorsForStyle(resolvedStyleId).color },
              ]}
            >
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
  navRecenterFloatingBtn: {
    position: 'absolute',
    right: 14,
    width: 44,
    height: 44,
    borderRadius: 22,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
    ...Shadows.elevated,
    zIndex: 50,
    elevation: 10,
  },
  mapRouteBadge: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 14,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
    ...Shadows.card,
    elevation: 5,
  },
  mapRouteBadgeActive: {},
  mapRouteBadgeInactive: {},
  mapRouteBadgeText: {
    fontSize: 11,
    fontWeight: '800',
  },
  nav3DPuck: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 2.5,
    borderColor: '#FFFFFF',
    ...Shadows.ambient,
    elevation: 6,
  },
  attributionContainer: {
    position: 'absolute',
    left: Spacing.sm,
    bottom: Spacing.xs,
    paddingHorizontal: Spacing.xs,
    paddingVertical: 1,
    borderRadius: 4,
  },
  attributionText: {
    fontSize: 8,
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
  navPuckContainer: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  navPuckHalo: {
    position: 'absolute',
    width: 40,
    height: 40,
    borderRadius: 20,
  },
  navPuckHeading: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 2.5,
    borderColor: '#FFFFFF',
    ...Shadows.card,
  },
  navPuckTip: {
    width: 0,
    height: 0,
    borderLeftWidth: 5,
    borderRightWidth: 5,
    borderBottomWidth: 10,
    borderLeftColor: 'transparent',
    borderRightColor: 'transparent',
    borderBottomColor: '#FFFFFF',
    marginTop: -4,
  },
  navPuckDot: {
    width: 24,
    height: 24,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 2.5,
    borderColor: '#FFFFFF',
    ...Shadows.card,
  },
  navPuckInner: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#FFFFFF',
  },
  partnerPuckWrap: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  partnerPuckRing: {
    position: 'absolute',
    width: 34,
    height: 34,
    borderRadius: 17,
  },
  partnerPuckDisc: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 2.5,
    borderColor: '#FFFFFF',
    ...Shadows.card,
  },
  partnerPuckInitial: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '800',
  },
  partnerPuckDiscMeetStop: {
    borderColor: '#F59E0B',
  },
  partnerPuckStopBadge: {
    position: 'absolute',
    top: 0,
    right: 0,
    width: 15,
    height: 15,
    borderRadius: 8,
    backgroundColor: '#F59E0B',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1.5,
    borderColor: '#FFFFFF',
  },
  partnerPuckStopBadgeText: {
    color: '#FFFFFF',
    fontSize: 9,
    fontWeight: '800',
  },
  destMarkerPill: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 2.5,
    borderColor: '#FFFFFF',
    ...Shadows.card,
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
