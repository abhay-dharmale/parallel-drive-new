import React, { useEffect, useRef, useCallback, useState, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ScrollView,
  Alert,
  ActivityIndicator,
  useWindowDimensions,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RootStackParamList } from '../navigation/RootNavigator';
import { Typography, Spacing, BorderRadius, Shadows } from '../utils/tokens';
import { useTheme } from '../utils/theme';
import {
  useAppState,
  useAppDispatch,
  useChannel,
  broadcastDestinationSet,
  broadcastDestinationClear,
} from '../context/AppContext';
import { supabase, authFetch } from '../services/supabaseClient';
import * as locationService from '../services/locationService';
import * as audioService from '../services/audioPlayerService';
import PartnerCard from '../components/PartnerCard';
import DestinationCard from '../components/DestinationCard';
import DestinationModal from '../components/DestinationModal';
import DriveMap, { MapFocusTarget } from '../components/DriveMap';
import VibeBar from '../components/VibeBar';
import VibeOverlay from '../components/VibeOverlay';
import MusicTab from '../components/MusicTab';
import {
  fetchDrivingRoute,
  hasMovedMaterially,
  cancelPendingRouteRequest,
  RouteResult,
} from '../services/routingService';

type Props = {
  navigation: NativeStackNavigationProp<RootStackParamList, 'ActiveDrive'>;
};

type ActiveTab = 'drive' | 'music';

export default function ActiveDriveScreen({ navigation }: Props): React.ReactElement {
  const { colors, isDark, toggleTheme } = useTheme();
  const insets = useSafeAreaInsets();
  const { width: screenWidth } = useWindowDimensions();
  const isNarrow = screenWidth < 360;

  const appState = useAppState();
  const dispatch = useAppDispatch();
  const channel = useChannel();

  const [activeTab, setActiveTab] = useState<ActiveTab>('drive');
  const [destModalOpen, setDestModalOpen] = useState(false);
  const [ending, setEnding] = useState(false);
  const [locationPermission, setLocationPermission] = useState<boolean | null>(null);

  // Routing and target focus state
  const [focusedTarget, setFocusedTarget] = useState<MapFocusTarget>('destination');
  const [destRoute, setDestRoute] = useState<RouteResult | null>(null);
  const [partnerRoute, setPartnerRoute] = useState<RouteResult | null>(null);
  const [isCalculatingRoute, setIsCalculatingRoute] = useState(false);
  const [routeFailed, setRouteFailed] = useState(false);

  const lastDestOriginRef = useRef<{ latitude: number; longitude: number } | null>(null);
  const lastRoutedDestRef = useRef<{ lat: number; lng: number } | null>(null);
  const lastPartnerOriginRef = useRef<{ latitude: number; longitude: number } | null>(null);
  const lastRoutedPartnerLocRef = useRef<{ latitude: number; longitude: number } | null>(null);

  const destRequestIdRef = useRef(0);
  const destTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isCalculatingDestRef = useRef(false);

  const partnerRequestIdRef = useRef(0);
  const partnerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isCalculatingPartnerRef = useRef(false);

  const trackingStartedRef = useRef(false);
  const channelRef = useRef(channel);
  channelRef.current = channel;
  const sessionRef = useRef(appState.session);
  sessionRef.current = appState.session;
  const userRef = useRef(appState.user);
  userRef.current = appState.user;
  const partnerConnectedRef = useRef(appState.partner?.isConnected ?? false);
  partnerConnectedRef.current = appState.partner?.isConnected ?? false;

  // ── Helper: Start Tracking Safely ─────────────────────────────
  const startTracking = useCallback(() => {
    const ch = channelRef.current;
    const sess = sessionRef.current;
    const usr = userRef.current;
    if (!ch || !sess || !usr || trackingStartedRef.current) return;
    trackingStartedRef.current = true;
    locationService.startLocationTracking(sess.id, usr.id, ch);
  }, []);

  // ── Location Permission & Initial Location ────────────────────
  useEffect(() => {
    let mounted = true;
    (async () => {
      const granted = await locationService.requestLocationPermission();
      if (!mounted) return;
      setLocationPermission(granted);

      if (granted) {
        const loc = await locationService.getCurrentLocation();
        if (loc && mounted) {
          dispatch({ type: 'SET_MY_LOCATION', payload: loc });
        }
        if (partnerConnectedRef.current) {
          startTracking();
        }
      }
    })();
    return () => {
      mounted = false;
    };
  }, [dispatch, startTracking]);

  // ── Start tracking when partner connects ──────────────────────
  useEffect(() => {
    if (
      appState.partner?.isConnected &&
      locationPermission === true &&
      !trackingStartedRef.current
    ) {
      startTracking();
    }
  }, [appState.partner?.isConnected, locationPermission, startTracking]);

  // ── Cleanup on unmount ────────────────────────────────────────
  useEffect(() => {
    return () => {
      locationService.stopLocationTracking();
      trackingStartedRef.current = false;
      if (destTimerRef.current) {
        clearTimeout(destTimerRef.current);
        destTimerRef.current = null;
      }
      if (partnerTimerRef.current) {
        clearTimeout(partnerTimerRef.current);
        partnerTimerRef.current = null;
      }
      destRequestIdRef.current++;
      partnerRequestIdRef.current++;
      cancelPendingRouteRequest();
    };
  }, []);

  // ── Deterministic Session Lifecycle State Model ──────────────
  const hasHadValidSessionRef = useRef(Boolean(appState.session?.id));
  const [startupFailed, setStartupFailed] = useState(false);

  useEffect(() => {
    if (appState.session?.id) {
      hasHadValidSessionRef.current = true;
    } else if (hasHadValidSessionRef.current) {
      navigation.replace('Home');
    }
  }, [appState.session?.id, navigation]);

  useEffect(() => {
    if (appState.session?.id) return;
    const timeout = setTimeout(() => {
      if (!hasHadValidSessionRef.current && !appState.session?.id) {
        setStartupFailed(true);
      }
    }, 3500);
    return () => clearTimeout(timeout);
  }, [appState.session?.id]);

  // ── End Drive Handler ─────────────────────────────────────────
  const handleEndDrive = useCallback(() => {
    Alert.alert(
      'End Drive',
      'Are you sure you want to end this driving session?',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'End Drive',
          style: 'destructive',
          onPress: async () => {
            setEnding(true);
            try {
              locationService.stopLocationTracking();
              trackingStartedRef.current = false;
              await audioService.unloadAudio();

              const sess = sessionRef.current;
              if (sess) {
                await authFetch(`/api/sessions/${sess.id}/end`, { method: 'PATCH' });
              }

              const ch = channelRef.current;
              if (ch) supabase.removeChannel(ch);
              dispatch({ type: 'CLEAR_SESSION' });
              navigation.replace('Home');
            } catch {
              setEnding(false);
            }
          },
        },
      ]
    );
  }, [dispatch, navigation]);

  // ── Driving Route to Destination ──────────────────────────────
  const { myLocation, myDestination, partner } = appState;

  useEffect(() => {
    // 1. Destination cleared or missing GPS
    if (!myLocation || !myDestination) {
      if (destTimerRef.current) {
        clearTimeout(destTimerRef.current);
        destTimerRef.current = null;
      }
      destRequestIdRef.current++;
      cancelPendingRouteRequest('destination');
      isCalculatingDestRef.current = false;
      setDestRoute(null);
      setIsCalculatingRoute(false);
      setRouteFailed(false);
      lastRoutedDestRef.current = null;
      lastDestOriginRef.current = null;
      return;
    }

    // 2. Check if destination target changed
    const destChanged =
      !lastRoutedDestRef.current ||
      lastRoutedDestRef.current.lat !== myDestination.lat ||
      lastRoutedDestRef.current.lng !== myDestination.lng;

    // 3. Check if origin moved materially (>50m)
    const moved = hasMovedMaterially(
      lastDestOriginRef.current,
      myLocation,
      50
    );

    // 4. If destination did not change and movement is sub-threshold:
    // Keep in-flight request or existing route intact without aborting!
    if (!destChanged && !moved && (destRoute !== null || isCalculatingDestRef.current)) {
      return;
    }

    // 5. If destination target changed, cancel prior request and reset state
    if (destChanged) {
      if (destTimerRef.current) {
        clearTimeout(destTimerRef.current);
        destTimerRef.current = null;
      }
      destRequestIdRef.current++;
      cancelPendingRouteRequest('destination');
      setDestRoute(null);
      lastRoutedDestRef.current = { lat: myDestination.lat, lng: myDestination.lng };
    }

    // 6. If origin moved materially while calculating, abort older request to restart
    if (moved && isCalculatingDestRef.current) {
      if (destTimerRef.current) {
        clearTimeout(destTimerRef.current);
        destTimerRef.current = null;
      }
      destRequestIdRef.current++;
      cancelPendingRouteRequest('destination');
    }

    const currentReqId = ++destRequestIdRef.current;
    const reqOrigin = { latitude: myLocation.latitude, longitude: myLocation.longitude };
    const reqDest = { latitude: myDestination.lat, longitude: myDestination.lng };

    isCalculatingDestRef.current = true;
    setIsCalculatingRoute(true);
    setRouteFailed(false);

    if (destTimerRef.current) {
      clearTimeout(destTimerRef.current);
    }

    destTimerRef.current = setTimeout(async () => {
      destTimerRef.current = null;
      try {
        const result = await fetchDrivingRoute(
          reqOrigin,
          reqDest,
          { purpose: 'destination' }
        );

        // Discard if superseded
        if (currentReqId !== destRequestIdRef.current) {
          return;
        }

        if (result) {
          setDestRoute(result);
          setRouteFailed(false);
          lastDestOriginRef.current = reqOrigin;
          lastRoutedDestRef.current = { lat: reqDest.latitude, lng: reqDest.longitude };
        } else {
          setRouteFailed(true);
        }
      } catch {
        if (currentReqId === destRequestIdRef.current) {
          setRouteFailed(true);
        }
      } finally {
        if (currentReqId === destRequestIdRef.current) {
          isCalculatingDestRef.current = false;
          setIsCalculatingRoute(false);
        }
      }
    }, 350);
  }, [
    myLocation?.latitude,
    myLocation?.longitude,
    myDestination?.lat,
    myDestination?.lng,
    destRoute,
  ]);

  // ── Driving Route to Partner (Optional) ───────────────────────
  useEffect(() => {
    // 1. Partner disconnected or missing location
    if (!myLocation || !partner?.location || !partner?.isConnected) {
      if (partnerTimerRef.current) {
        clearTimeout(partnerTimerRef.current);
        partnerTimerRef.current = null;
      }
      partnerRequestIdRef.current++;
      cancelPendingRouteRequest('partner');
      isCalculatingPartnerRef.current = false;
      setPartnerRoute(null);
      lastRoutedPartnerLocRef.current = null;
      lastPartnerOriginRef.current = null;
      return;
    }

    // 2. Check if partner or self moved materially (>60m)
    const partnerMoved = hasMovedMaterially(
      lastRoutedPartnerLocRef.current,
      partner.location,
      60
    );

    const myMoved = hasMovedMaterially(
      lastPartnerOriginRef.current,
      myLocation,
      60
    );

    // 3. If movement is sub-threshold and we have a route or calculation in-flight:
    // Keep in-flight request or existing route intact without aborting!
    if (!partnerMoved && !myMoved && (partnerRoute !== null || isCalculatingPartnerRef.current)) {
      return;
    }

    // 4. If material movement occurred while calculating, abort older request
    if ((partnerMoved || myMoved) && isCalculatingPartnerRef.current) {
      if (partnerTimerRef.current) {
        clearTimeout(partnerTimerRef.current);
        partnerTimerRef.current = null;
      }
      partnerRequestIdRef.current++;
      cancelPendingRouteRequest('partner');
    }

    const currentReqId = ++partnerRequestIdRef.current;
    const reqOrigin = { latitude: myLocation.latitude, longitude: myLocation.longitude };
    const reqPartnerLoc = {
      latitude: partner.location.latitude,
      longitude: partner.location.longitude,
    };

    isCalculatingPartnerRef.current = true;

    if (partnerTimerRef.current) {
      clearTimeout(partnerTimerRef.current);
    }

    partnerTimerRef.current = setTimeout(async () => {
      partnerTimerRef.current = null;
      try {
        const result = await fetchDrivingRoute(
          reqOrigin,
          reqPartnerLoc,
          { purpose: 'partner' }
        );

        if (currentReqId !== partnerRequestIdRef.current) {
          return;
        }

        if (result) {
          setPartnerRoute(result);
          lastPartnerOriginRef.current = reqOrigin;
          lastRoutedPartnerLocRef.current = reqPartnerLoc;
        }
      } catch {
        // Safe ignore
      } finally {
        if (currentReqId === partnerRequestIdRef.current) {
          isCalculatingPartnerRef.current = false;
        }
      }
    }, 500);
  }, [
    myLocation?.latitude,
    myLocation?.longitude,
    partner?.location?.latitude,
    partner?.location?.longitude,
    partner?.isConnected,
    partnerRoute,
  ]);

  // Active road route geometry for map
  const activeRouteGeometry = useMemo(() => {
    if (focusedTarget === 'partner' && partnerRoute) {
      return partnerRoute.geometry;
    }
    return destRoute?.geometry ?? null;
  }, [focusedTarget, partnerRoute, destRoute]);

  // Fallback target if destination cleared
  useEffect(() => {
    if (!myDestination && focusedTarget === 'destination') {
      setFocusedTarget(partner?.location ? 'partner' : 'user');
    }
  }, [myDestination, partner?.location, focusedTarget]);

  // ── Render: Transient Unresolved Startup State ────────────────
  if (!appState.session?.id) {
    if (startupFailed) {
      return (
        <SafeAreaView
          style={[styles.container, styles.centerContent, { backgroundColor: colors.background }]}
          edges={['top', 'bottom']}
        >
          <Text style={[styles.errorTitle, { color: colors.onBackground }]}>
            Drive Session Unresolved
          </Text>
          <Text style={[styles.errorSubtitle, { color: colors.onSurfaceVariant }]}>
            Unable to connect to your live drive session. Your drive data remains private.
          </Text>
          <TouchableOpacity
            style={[
              styles.endButton,
              { backgroundColor: colors.primary, minWidth: 140, paddingVertical: Spacing.md },
            ]}
            onPress={() => navigation.replace('Home')}
            accessibilityRole="button"
            accessibilityLabel="Return to Home screen"
          >
            <Text style={[styles.endButtonText, { color: colors.onPrimary }]}>
              Return Home
            </Text>
          </TouchableOpacity>
        </SafeAreaView>
      );
    }

    return (
      <SafeAreaView
        style={[styles.container, styles.centerContent, { backgroundColor: colors.background }]}
        edges={['top', 'bottom']}
      >
        <ActivityIndicator size="large" color={colors.primary} />
        <Text style={[styles.loadingText, { color: colors.onSurfaceVariant }]}>
          Connecting to live drive session...
        </Text>
      </SafeAreaView>
    );
  }

  const { session, user, music, lastVibe } = appState;

  return (
    <SafeAreaView
      style={[styles.container, { backgroundColor: colors.background }]}
      edges={['top']}
    >
      {/* ── Top Header ───────────────────────────────────────── */}
      <View
        style={[
          styles.header,
          {
            backgroundColor: colors.background,
            borderBottomColor: colors.divider,
          },
        ]}
      >
        <View style={styles.headerLeft}>
          <Text style={[styles.headerLabel, { color: colors.onSurfaceVariant }]}>
            Drive Code
          </Text>
          <Text
            style={[styles.headerCode, { color: colors.primary }]}
            accessibilityLabel={`Session code: ${session?.code}`}
          >
            {session?.code ?? '------'}
          </Text>
        </View>

        <View style={styles.headerRight}>
          {/* Theme switcher */}
          <TouchableOpacity
            onPress={toggleTheme}
            style={[
              styles.iconBtn,
              {
                backgroundColor: isDark
                  ? colors.surfaceContainerHigh
                  : colors.surfaceContainer,
              },
            ]}
            accessibilityRole="button"
            accessibilityLabel="Toggle light or dark theme"
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          >
            <Text style={styles.themeIcon}>{isDark ? '☀️' : '🌙'}</Text>
          </TouchableOpacity>

          {/* End drive */}
          <TouchableOpacity
            onPress={handleEndDrive}
            disabled={ending}
            style={[styles.endButton, { backgroundColor: colors.errorContainer }]}
            accessibilityRole="button"
            accessibilityLabel="End drive"
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          >
            {ending ? (
              <ActivityIndicator color={colors.error} size="small" />
            ) : (
              <Text style={[styles.endButtonText, { color: colors.error }]}>
                End
              </Text>
            )}
          </TouchableOpacity>
        </View>
      </View>

      {/* ── Tab Content ──────────────────────────────────────── */}
      <View style={styles.tabContent}>
        {activeTab === 'drive' ? (
          <View style={styles.driveContainer}>
            <ScrollView
              style={styles.scroll}
              contentContainerStyle={styles.scrollContent}
              showsVerticalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
            >
              {/* ── Compact Information Row (Partner & Destination) ── */}
              <View style={[styles.infoRow, isNarrow && styles.infoRowStacked]}>
                {/* Left Card: Partner */}
                <View style={styles.infoCardWrapper}>
                  <PartnerCard
                    partner={partner}
                    sessionCode={session?.code}
                    sessionStatus={session?.status}
                    roadRoute={partnerRoute}
                    isSelectedTarget={focusedTarget === 'partner'}
                    onFocusPress={() => setFocusedTarget('partner')}
                  />
                </View>

                {/* Right Card: Destination */}
                <View style={styles.infoCardWrapper}>
                  <DestinationCard
                    destination={myDestination}
                    roadRoute={destRoute}
                    isCalculatingRoute={isCalculatingRoute}
                    routeFailed={routeFailed}
                    isSelectedTarget={focusedTarget === 'destination'}
                    onFocusPress={() => setFocusedTarget('destination')}
                    onChangePress={() => setDestModalOpen(true)}
                    onClearPress={() => {
                      dispatch({
                        type: 'SET_MY_DESTINATION',
                        payload: { destination: null },
                      });
                      if (channel && user) {
                        broadcastDestinationClear(
                          channel,
                          user.displayName || 'Driver',
                          user.id
                        );
                      }
                    }}
                  />
                </View>
              </View>

              {/* ── Interactive Navigation Map ───────────────────── */}
              <DriveMap
                myLocation={myLocation}
                partnerLocation={partner?.location ?? null}
                partnerProximity={partner?.proximity ?? null}
                destination={myDestination}
                routeGeometry={activeRouteGeometry}
                focusedTarget={focusedTarget}
              />

              {/* Location permission warning if denied */}
              {locationPermission === false && (
                <View
                  style={[
                    styles.warningCard,
                    { backgroundColor: colors.errorContainer },
                  ]}
                >
                  <Text style={[styles.warningText, { color: colors.error }]}>
                    📍 Location access denied. Proximity tracking unavailable. Grant
                    location permission in Settings to enable proximity.
                  </Text>
                </View>
              )}
            </ScrollView>

            {/* Quick Vibe Strip at bottom of Drive Tab */}
            <VibeBar />
          </View>
        ) : (
          <MusicTab />
        )}
      </View>

      {/* ── Bottom Two-Tab Navigation Bar ─────────────────────── */}
      <View
        style={[
          styles.bottomNav,
          {
            backgroundColor: isDark
              ? colors.surfaceContainerLow
              : colors.surfaceContainerLowest,
            borderTopColor: colors.divider,
            paddingBottom: Math.max(insets.bottom, Spacing.xs),
          },
        ]}
      >
        <TouchableOpacity
          style={[
            styles.navTab,
            activeTab === 'drive' && [
              styles.navTabActive,
              {
                backgroundColor: isDark
                  ? colors.surfaceContainerHigh
                  : colors.surfaceContainer,
              },
            ],
          ]}
          onPress={() => setActiveTab('drive')}
          activeOpacity={0.8}
          accessibilityRole="tab"
          accessibilityState={{ selected: activeTab === 'drive' }}
          accessibilityLabel="Drive view"
        >
          <Text style={styles.navIcon}>🧭</Text>
          <Text
            style={[
              styles.navLabel,
              {
                color: activeTab === 'drive' ? colors.primary : colors.outline,
                fontWeight: activeTab === 'drive' ? '700' : '500',
              },
            ]}
          >
            Drive
          </Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={[
            styles.navTab,
            activeTab === 'music' && [
              styles.navTabActive,
              {
                backgroundColor: isDark
                  ? colors.surfaceContainerHigh
                  : colors.surfaceContainer,
              },
            ],
          ]}
          onPress={() => setActiveTab('music')}
          activeOpacity={0.8}
          accessibilityRole="tab"
          accessibilityState={{ selected: activeTab === 'music' }}
          accessibilityLabel="Music view"
        >
          <View style={styles.musicTabIconWrapper}>
            <Text style={styles.navIcon}>🎵</Text>
            {music.isPlaying && (
              <View
                style={[
                  styles.playingBadge,
                  { backgroundColor: colors.primary },
                ]}
              />
            )}
          </View>
          <Text
            style={[
              styles.navLabel,
              {
                color: activeTab === 'music' ? colors.primary : colors.outline,
                fontWeight: activeTab === 'music' ? '700' : '500',
              },
            ]}
          >
            Music
          </Text>
        </TouchableOpacity>
      </View>

      {/* ── Destination Modal ─────────────────────────────────── */}
      <DestinationModal
        isOpen={destModalOpen}
        onClose={() => setDestModalOpen(false)}
        currentDestination={myDestination}
        onSelect={(dest) => {
          dispatch({
            type: 'SET_MY_DESTINATION',
            payload: { destination: dest },
          });
          setFocusedTarget('destination');
          if (channel && user) {
            broadcastDestinationSet(
              channel,
              dest,
              user.displayName || 'Driver',
              user.id
            );
          }
        }}
        onClear={() => {
          dispatch({
            type: 'SET_MY_DESTINATION',
            payload: { destination: null },
          });
          if (channel && user) {
            broadcastDestinationClear(
              channel,
              user.displayName || 'Driver',
              user.id
            );
          }
        }}
      />

      {/* ── Vibe Overlay (Non-blocking) ───────────────────────── */}
      <VibeOverlay
        vibe={lastVibe}
        onFinished={() => dispatch({ type: 'SET_LAST_VIBE', payload: null })}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: Spacing.xl,
    paddingVertical: Spacing.sm + 2,
    borderBottomWidth: 1,
  },
  headerLeft: {
    justifyContent: 'center',
  },
  headerLabel: {
    ...Typography.labelMd,
    fontSize: 11,
    letterSpacing: 0.5,
    textTransform: 'uppercase',
  },
  headerCode: {
    ...Typography.headlineMd,
    fontSize: 22,
    fontWeight: '800',
    letterSpacing: 4,
  },
  headerRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
  },
  iconBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: 'center',
    justifyContent: 'center',
  },
  themeIcon: {
    fontSize: 16,
  },
  endButton: {
    paddingHorizontal: Spacing.md + 2,
    paddingVertical: Spacing.xs + 4,
    borderRadius: BorderRadius.full,
    minWidth: 64,
    alignItems: 'center',
    justifyContent: 'center',
  },
  endButtonText: {
    ...Typography.labelLg,
    fontSize: 13,
    fontWeight: '700',
  },
  tabContent: {
    flex: 1,
  },
  driveContainer: {
    flex: 1,
  },
  scroll: {
    flex: 1,
  },
  scrollContent: {
    paddingHorizontal: Spacing.md,
    paddingTop: Spacing.md,
    paddingBottom: Spacing.xl,
    gap: Spacing.md,
  },
  infoRow: {
    flexDirection: 'row',
    gap: Spacing.sm,
    alignItems: 'stretch',
  },
  infoRowStacked: {
    flexDirection: 'column',
  },
  infoCardWrapper: {
    flex: 1,
  },
  warningCard: {
    borderRadius: BorderRadius.lg,
    padding: Spacing.md,
  },
  warningText: {
    ...Typography.bodySm,
    lineHeight: 18,
  },
  bottomNav: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-around',
    paddingTop: Spacing.xs + 2,
    borderTopWidth: 1,
    minHeight: 56,
  },
  navTab: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: Spacing.xs + 2,
    paddingVertical: Spacing.sm,
    marginHorizontal: Spacing.md,
    borderRadius: BorderRadius.full,
    minHeight: 44,
  },
  navTabActive: {
    ...Shadows.ambient,
  },
  navIcon: {
    fontSize: 18,
  },
  navLabel: {
    ...Typography.labelLg,
    fontSize: 14,
  },
  musicTabIconWrapper: {
    position: 'relative',
  },
  playingBadge: {
    position: 'absolute',
    top: -2,
    right: -4,
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  centerContent: {
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: Spacing.xl,
  },
  errorTitle: {
    ...Typography.headlineMd,
    textAlign: 'center',
    marginBottom: Spacing.sm,
  },
  errorSubtitle: {
    ...Typography.bodyMd,
    textAlign: 'center',
    marginBottom: Spacing.xl,
    maxWidth: 300,
  },
  loadingText: {
    ...Typography.bodyMd,
    marginTop: Spacing.md,
    textAlign: 'center',
  },
});
