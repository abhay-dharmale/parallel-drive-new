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
  PanResponder,
  AppState as RNAppState,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RootStackParamList } from '../navigation/RootNavigator';
import { Typography, Spacing, BorderRadius, Shadows } from '../utils/tokens';
import { useTheme } from '../utils/theme';
import { useNotification } from '../context/NotificationContext';
import {
  useAppState,
  useAppDispatch,
  useChannel,
  broadcastDestinationSet,
  broadcastDestinationClear,
  broadcastSessionDecision,
  broadcastRouteProposal,
  broadcastRouteDecision,
} from '../context/AppContext';
import { supabase, authFetch } from '../services/supabaseClient';
import { clearActiveSession } from '../services/sessionStorage';
import * as locationService from '../services/locationService';
import * as audioService from '../services/audioPlayerService';
import BrandLogo from '../components/BrandLogo';
import PartnerCard from '../components/PartnerCard';
import DestinationCard from '../components/DestinationCard';
import DestinationModal from '../components/DestinationModal';
import DriveMap, { MapFocusTarget } from '../components/DriveMap';
import VibeBar from '../components/VibeBar';
import VibeOverlay from '../components/VibeOverlay';
import MusicTab from '../components/MusicTab';
import SessionContinuationModal from '../components/SessionContinuationModal';
import RouteProposalModal from '../components/RouteProposalModal';
import NotificationSettingsModal from '../components/NotificationSettingsModal';
import { shareSessionInvite } from '../utils/shareUtils';
import {
  fetchDrivingRoute,
  hasMovedMaterially,
  cancelPendingRouteRequest,
  RouteResult,
  RouteOption,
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
  const { notify, registerNavigationHandler } = useNotification();

  const [activeTab, setActiveTab] = useState<ActiveTab>('drive');
  const [destModalOpen, setDestModalOpen] = useState(false);
  const [ending, setEnding] = useState(false);
  const [locationPermission, setLocationPermission] = useState<boolean | null>(null);
  const [notificationSettingsVisible, setNotificationSettingsVisible] = useState(false);
  const [selectedRouteId, setSelectedRouteId] = useState<string | null>(null);

  // Register interactive notification tap handler
  useEffect(() => {
    return registerNavigationHandler((target) => {
      if (target === 'music') {
        setActiveTab('music');
      } else if (target === 'drive') {
        setActiveTab('drive');
      } else if (target === 'destination' || target === 'route') {
        setActiveTab('drive');
        setFocusedTarget('destination');
      } else if (target === 'partner') {
        setActiveTab('drive');
        setFocusedTarget('partner');
      }
    });
  }, [registerNavigationHandler]);

  // Live 1-second interval ticker for active session timer
  const [nowTick, setNowTick] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => {
      setNowTick(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  // Update timer immediately upon returning to foreground
  useEffect(() => {
    const subscription = RNAppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        setNowTick(Date.now());
      }
    });
    return () => {
      subscription.remove();
    };
  }, []);

  // Auto-dismiss expired route proposals
  useEffect(() => {
    if (appState.routeProposal?.expiresAt) {
      const exp = new Date(appState.routeProposal.expiresAt).getTime();
      if (exp <= nowTick) {
        dispatch({ type: 'SET_ROUTE_PROPOSAL', payload: null });
      }
    }
  }, [appState.routeProposal?.expiresAt, nowTick, dispatch]);

  // Session continuation prompt state
  const [continuationModalOpen, setContinuationModalOpen] = useState(false);
  const [remainingMinutes, setRemainingMinutes] = useState(360);
  const dismissedCheckinRef = useRef<string | null>(null);

  // Swipe gesture between Drive and Music tabs
  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_evt, gestureState) => {
          // Deliberate horizontal swipe only (|dx| > 60 and |dx| > 2.5 * |dy|)
          return (
            Math.abs(gestureState.dx) > 60 &&
            Math.abs(gestureState.dx) > 2.5 * Math.abs(gestureState.dy)
          );
        },
        onPanResponderRelease: (_evt, gestureState) => {
          if (gestureState.dx < -60) {
            // Swipe left: Drive -> Music
            setActiveTab('music');
          } else if (gestureState.dx > 60) {
            // Swipe right: Music -> Drive
            setActiveTab('drive');
          }
        },
      }),
    []
  );

  // Formatted drive elapsed time
  const driveTimeFormatted = useMemo(() => {
    const activatedAt = appState.session?.activatedAt;
    if (!activatedAt) return '00:00';
    const elapsedSec = Math.max(0, Math.floor((nowTick - new Date(activatedAt).getTime()) / 1000));
    const hours = Math.floor(elapsedSec / 3600);
    const mins = Math.floor((elapsedSec % 3600) / 60);
    const secs = elapsedSec % 60;
    if (hours > 0) {
      return `${hours}h ${mins.toString().padStart(2, '0')}m ${secs.toString().padStart(2, '0')}s`;
    }
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  }, [appState.session?.activatedAt, nowTick]);

  // Formatted remaining lease time
  const leaseRemainingFormatted = useMemo(() => {
    const leaseExpiresAt = appState.session?.leaseExpiresAt;
    if (!leaseExpiresAt) return 'Active';
    const remainingMs = new Date(leaseExpiresAt).getTime() - nowTick;
    if (remainingMs <= 0) return 'Expiring';
    const totalMinutes = Math.floor(remainingMs / 60000);
    const hours = Math.floor(totalMinutes / 60);
    const mins = totalMinutes % 60;
    return hours > 0 ? `${hours}h ${mins}m left` : `${mins}m left`;
  }, [appState.session?.leaseExpiresAt, nowTick]);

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
    const ch = channelRef.current || channel;
    const sess = sessionRef.current;
    const usr = userRef.current;
    if (!ch || !sess || !usr || trackingStartedRef.current) return;
    trackingStartedRef.current = true;
    locationService.startLocationTracking(sess.id, usr.id, ch, (coords) => {
      dispatch({ type: 'SET_MY_LOCATION', payload: coords });
    });
  }, [channel, dispatch]);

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
        startTracking();
      }
    })();
    return () => {
      mounted = false;
    };
  }, [dispatch, startTracking]);

  // ── Start tracking when channel connects or permission granted ─
  useEffect(() => {
    if (
      locationPermission === true &&
      (channelRef.current || channel) &&
      !trackingStartedRef.current
    ) {
      startTracking();
    }
  }, [channel, locationPermission, startTracking]);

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
              await clearActiveSession();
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

  // ── Session Continuation Prompt & Decision ───────────────────
  useEffect(() => {
    const leaseExpiresAt = appState.session?.leaseExpiresAt;
    if (!leaseExpiresAt) return;

    const checkLease = () => {
      const remainingMs = new Date(leaseExpiresAt).getTime() - Date.now();
      const mins = Math.max(0, Math.floor(remainingMs / 60000));
      setRemainingMinutes(mins);

      // Prompt 15 minutes before lease expires
      if (mins <= 15 && mins > 0) {
        const checkinId = appState.session?.checkinId || `checkin-${leaseExpiresAt}`;
        if (dismissedCheckinRef.current !== checkinId) {
          setContinuationModalOpen(true);
        }
      }
    };

    checkLease();
    const interval = setInterval(checkLease, 20000);
    return () => clearInterval(interval);
  }, [appState.session?.leaseExpiresAt, appState.session?.checkinId]);

  const handleSessionDecision = useCallback(
    async (action: 'keep_6h' | 'end_1h' | 'end_2h' | 'end_now') => {
      const sess = sessionRef.current;
      if (!sess) return;

      const checkinId = `checkin-${Date.now()}`;
      dismissedCheckinRef.current = checkinId;
      setContinuationModalOpen(false);

      if (action === 'end_now') {
        handleEndDrive();
        return;
      }

      try {
        const res = await authFetch(`/api/sessions/${sess.id}/decision`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action, checkinId }),
        });

        if (res.ok) {
          const data = await res.json();
          dispatch({
            type: 'UPDATE_SESSION_LIFECYCLE',
            payload: {
              leaseExpiresAt: data.leaseExpiresAt,
              maxExpiresAt: data.maxExpiresAt,
              scheduledEndAt: data.scheduledEndAt,
              checkinId: data.checkinId,
            },
          });

          const ch = channelRef.current;
          if (ch) {
            broadcastSessionDecision(
              ch,
              action,
              data.leaseExpiresAt,
              data.maxExpiresAt,
              data.scheduledEndAt,
              data.checkinId,
              userRef.current?.displayName || 'Driver'
            );
          }
        }
      } catch (err) {
        console.warn('[ActiveDrive] session decision error:', err);
      }
    },
    [dispatch, handleEndDrive]
  );

  // ── Driving Route to Destination ──────────────────────────────
  const { myLocation, myDestination, partner } = appState;

  useEffect(() => {
    // 1. Destination cleared, missing GPS, or unresolved coordinates (0, 0)
    if (!myLocation || !myDestination || (myDestination.lat === 0 && myDestination.lng === 0)) {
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
    if (selectedRouteId && destRoute?.alternatives) {
      const chosen = destRoute.alternatives.find((a) => a.id === selectedRouteId);
      if (chosen && chosen.geometry) {
        return chosen.geometry;
      }
    }
    return destRoute?.geometry ?? null;
  }, [focusedTarget, partnerRoute, destRoute, selectedRouteId]);

  // Fallback target if destination cleared
  useEffect(() => {
    if (!myDestination && focusedTarget === 'destination') {
      setFocusedTarget(partner?.location ? 'partner' : 'user');
    }
  }, [myDestination, partner?.location, focusedTarget]);

  // ── Sync Accepted Alternative Route to Local Navigation ──────
  useEffect(() => {
    const accepted = appState.acceptedAlternativeRoute;
    if (!accepted) return;

    const targetSummary =
      typeof accepted === 'object' && 'summary' in accepted ? accepted.summary : '';
    if (!targetSummary) return;

    // 1. If destRoute already contains alternatives, select the matching one
    if (destRoute?.alternatives && destRoute.alternatives.length > 0) {
      const match = destRoute.alternatives.find(
        (a) =>
          a.summary.toLowerCase().includes(targetSummary.toLowerCase()) ||
          targetSummary.toLowerCase().includes(a.summary.toLowerCase())
      );
      if (match) {
        setSelectedRouteId(match.id);
        return;
      }
    }

    // 2. If no matching alternative is loaded, fetch routes from local GPS to destination
    if (myLocation && myDestination) {
      fetchDrivingRoute(
        { latitude: myLocation.latitude, longitude: myLocation.longitude },
        { latitude: myDestination.lat, longitude: myDestination.lng },
        { purpose: 'destination' }
      )
        .then((result) => {
          if (result) {
            setDestRoute(result);
            if (result.alternatives && result.alternatives.length > 0) {
              const match = result.alternatives.find(
                (a) =>
                  a.summary.toLowerCase().includes(targetSummary.toLowerCase()) ||
                  targetSummary.toLowerCase().includes(a.summary.toLowerCase())
              );
              if (match) {
                setSelectedRouteId(match.id);
              } else if (result.selectedRouteId) {
                setSelectedRouteId(result.selectedRouteId);
              }
            }
          }
        })
        .catch(console.warn);
    }
  }, [
    appState.acceptedAlternativeRoute,
    myLocation?.latitude,
    myLocation?.longitude,
    myDestination?.lat,
    myDestination?.lng,
    destRoute?.alternatives,
  ]);

  // ── Route Proposal & Share Handlers ───────────────────────────
  const handleProposeRoute = useCallback(async (routeOpt: RouteOption) => {
    const ch = channelRef.current || channel;
    const sess = sessionRef.current;
    const usr = userRef.current;
    const dest = appState.myDestination;
    if (!ch || !sess || !usr || !dest) return;

    const proposalId = `prop-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    const success = await broadcastRouteProposal(
      ch,
      {
        proposalId,
        proposerUserId: usr.id,
        proposerName: usr.displayName || 'Driver',
        destination: { name: dest.name },
        alternativeRouteSummary: routeOpt.summary,
        deltaDistanceMeters: routeOpt.deltaDistanceMeters,
        deltaDurationSeconds: routeOpt.deltaDurationSeconds,
      },
      sess.id
    );

    if (success) {
      notify({
        id: proposalId,
        type: 'route',
        priority: 'normal',
        title: 'Proposal Sent',
        message: `Proposed route via ${routeOpt.summary} to ${appState.partner?.displayName || 'partner'}.`,
        duration: 4000,
      });
    } else {
      notify({
        id: `prop-err-${Date.now()}`,
        type: 'route',
        priority: 'high',
        title: 'Proposal Failed',
        message: 'Could not send route proposal. Please check your connection and try again.',
        duration: 4000,
      });
    }
  }, [channel, appState.myDestination, appState.partner?.displayName, notify]);

  const handleSelectRoute = useCallback(
    (route: RouteOption) => {
      setSelectedRouteId(route.id);
      handleProposeRoute(route);
    },
    [handleProposeRoute]
  );

  const handleAcceptRouteProposal = useCallback(async () => {
    const prop = appState.routeProposal;
    const ch = channelRef.current || channel;
    const sess = sessionRef.current;
    const usr = userRef.current;
    if (!prop || !ch || !sess || !usr) return;

    const proposalId = prop.proposalId || prop.id;
    const summary = prop.alternativeRouteSummary || prop.routeSummary?.summary || 'Alternative Route';

    const success = await broadcastRouteDecision(
      ch,
      proposalId,
      'accepted',
      usr.displayName || 'Driver',
      usr.id,
      sess.id,
      summary
    );

    if (success) {
      dispatch({
        type: 'SET_ACCEPTED_ALTERNATIVE_ROUTE',
        payload: {
          proposalId,
          summary,
        },
      });
    }
    dispatch({ type: 'SET_ROUTE_PROPOSAL', payload: null });
  }, [appState.routeProposal, channel, dispatch]);

  const handleDismissVibe = useCallback(() => {
    dispatch({ type: 'SET_LAST_VIBE', payload: null });
  }, [dispatch]);

  const handleRejectRouteProposal = useCallback(async () => {
    const prop = appState.routeProposal;
    const ch = channelRef.current || channel;
    const sess = sessionRef.current;
    const usr = userRef.current;
    if (!prop || !ch || !sess || !usr) return;

    const proposalId = prop.proposalId || prop.id;
    const summary = prop.alternativeRouteSummary || prop.routeSummary?.summary || 'Alternative Route';

    await broadcastRouteDecision(
      ch,
      proposalId,
      'rejected',
      usr.displayName || 'Driver',
      usr.id,
      sess.id,
      summary
    );

    dispatch({ type: 'SET_ROUTE_PROPOSAL', payload: null });
  }, [appState.routeProposal, channel, dispatch]);

  const handleShareInvite = useCallback(() => {
    if (!appState.session?.code) return;
    shareSessionInvite({
      code: appState.session.code,
      senderName: appState.user?.displayName || 'Driver',
    });
  }, [appState.session?.code, appState.user?.displayName]);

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
            onPress={() => {
              void clearActiveSession();
              navigation.replace('Home');
            }}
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
          <BrandLogo size={28} showWordmark={false} animated={false} style={{ marginRight: 8 }} />
          <View>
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
        </View>

        <View style={styles.headerRight}>
          {/* Share session invitation link */}
          <TouchableOpacity
            onPress={handleShareInvite}
            style={[
              styles.iconBtn,
              {
                backgroundColor: isDark
                  ? colors.surfaceContainerHigh
                  : colors.surfaceContainer,
              },
            ]}
            accessibilityRole="button"
            accessibilityLabel="Share session invitation link"
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          >
            <Text style={[styles.headerIconText, { color: colors.primary }]}>🔗</Text>
          </TouchableOpacity>

          {/* Notification settings */}
          <TouchableOpacity
            onPress={() => setNotificationSettingsVisible(true)}
            style={[
              styles.iconBtn,
              {
                backgroundColor: isDark
                  ? colors.surfaceContainerHigh
                  : colors.surfaceContainer,
              },
            ]}
            accessibilityRole="button"
            accessibilityLabel="Open notification preferences"
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          >
            <Text style={[styles.headerIconText, { color: colors.onSurface }]}>⚙</Text>
          </TouchableOpacity>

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
            <Text style={[styles.themeIcon, { color: colors.onSurface }]}>◐</Text>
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

      {/* ── Tab Content (with Swipe between Drive and Music) ──── */}
      <View style={styles.tabContent} {...panResponder.panHandlers}>
        <View
          style={[
            styles.driveContainer,
            { display: activeTab === 'drive' ? 'flex' : 'none' },
          ]}
        >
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
                    const ch = channelRef.current || channel;
                    const usr = userRef.current || user;
                    if (ch && usr) {
                      broadcastDestinationClear(
                        ch,
                        usr.displayName || 'Driver',
                        usr.id
                      );
                    }
                  }}
                  alternativeRoutes={destRoute?.alternatives}
                  selectedRouteId={selectedRouteId ?? undefined}
                  onSelectRoute={(opt) => setSelectedRouteId(opt.id)}
                  onProposeRoute={handleProposeRoute}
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
              alternativeRoutes={focusedTarget === 'destination' ? destRoute?.alternatives : undefined}
              selectedRouteId={selectedRouteId ?? undefined}
              onSelectRoute={handleSelectRoute}
            />

            {/* ── Compact Drive Status Strip ───────────────────── */}
            <View
              style={[
                styles.statusStrip,
                {
                  backgroundColor: isDark
                    ? colors.surfaceContainer
                    : colors.surfaceContainerLow,
                  borderColor: colors.divider,
                },
              ]}
            >
              <View style={styles.statusCol}>
                <Text style={[styles.statusLabel, { color: colors.onSurfaceVariant }]}>
                  PARTNER
                </Text>
                <Text
                  style={[
                    styles.statusVal,
                    {
                      color: partner?.isConnected ? colors.primary : colors.error,
                    },
                  ]}
                >
                  {partner?.isConnected ? '● Live' : '○ Offline'}
                </Text>
              </View>

              <View style={styles.statusDivider} />

              <View style={styles.statusCol}>
                <Text style={[styles.statusLabel, { color: colors.onSurfaceVariant }]}>
                  DRIVE TIME
                </Text>
                <Text style={[styles.statusVal, { color: colors.onSurface }]}>
                  {driveTimeFormatted}
                </Text>
              </View>

              <View style={styles.statusDivider} />

              <View style={styles.statusCol}>
                <Text style={[styles.statusLabel, { color: colors.onSurfaceVariant }]}>
                  LEASE LEFT
                </Text>
                <Text style={[styles.statusVal, { color: colors.onSurface }]}>
                  {leaseRemainingFormatted}
                </Text>
              </View>
            </View>

            {/* Location permission warning if denied */}
            {locationPermission === false && (
              <View
                style={[
                  styles.warningCard,
                  { backgroundColor: colors.errorContainer },
                ]}
              >
                <Text style={[styles.warningText, { color: colors.error }]}>
                  ▲ Location access denied. Proximity tracking unavailable. Grant
                  location permission in Settings to enable proximity.
                </Text>
              </View>
            )}
          </ScrollView>

          {/* Quick Vibe Strip at bottom of Drive Tab */}
          <VibeBar />
        </View>

        {/* Music Tab stays mounted at all times to preserve search state and player! */}
        <View
          style={[
            styles.musicContainer,
            { display: activeTab === 'music' ? 'flex' : 'none' },
          ]}
        >
          <MusicTab />
        </View>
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
          <Text
            style={[
              styles.navIcon,
              { color: activeTab === 'drive' ? colors.primary : colors.outline },
            ]}
          >
            ◈
          </Text>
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
            <Text
              style={[
                styles.navIcon,
                { color: activeTab === 'music' ? colors.primary : colors.outline },
              ]}
            >
              ♫
            </Text>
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
          const ch = channelRef.current || channel;
          const usr = userRef.current || user;
          if (ch && usr) {
            broadcastDestinationSet(
              ch,
              dest,
              usr.displayName || 'Driver',
              usr.id
            );
          }
        }}
        onClear={() => {
          dispatch({
            type: 'SET_MY_DESTINATION',
            payload: { destination: null },
          });
          const ch = channelRef.current || channel;
          const usr = userRef.current || user;
          if (ch && usr) {
            broadcastDestinationClear(
              ch,
              usr.displayName || 'Driver',
              usr.id
            );
          }
        }}
      />

      {/* ── Vibe Overlay (Non-blocking) ───────────────────────── */}
      <VibeOverlay
        vibe={lastVibe}
        onFinished={handleDismissVibe}
      />

      {/* ── Session Continuation Modal ─────────────────────────── */}
      <SessionContinuationModal
        visible={continuationModalOpen}
        remainingMinutes={remainingMinutes}
        onDecision={handleSessionDecision}
        onDismiss={() => setContinuationModalOpen(false)}
      />

      {/* ── Partner Route Proposal Modal ───────────────────────── */}
      <RouteProposalModal
        visible={Boolean(appState.routeProposal)}
        proposal={appState.routeProposal}
        onAccept={handleAcceptRouteProposal}
        onReject={handleRejectRouteProposal}
      />

      {/* ── Notification Preferences Settings Modal ────────────── */}
      <NotificationSettingsModal
        visible={notificationSettingsVisible}
        onClose={() => setNotificationSettingsVisible(false)}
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
    flexDirection: 'row',
    alignItems: 'center',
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
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  themeIcon: {
    fontSize: 18,
  },
  headerIconText: {
    fontSize: 18,
  },
  endButton: {
    paddingHorizontal: Spacing.md + 4,
    minHeight: 44,
    borderRadius: BorderRadius.full,
    minWidth: 68,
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
  musicContainer: {
    flex: 1,
  },
  statusStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-around',
    paddingVertical: Spacing.sm,
    paddingHorizontal: Spacing.md,
    borderRadius: BorderRadius.lg,
    borderWidth: 1,
    ...Shadows.subtle,
  },
  statusCol: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: Spacing.xs,
  },
  statusLabel: {
    ...Typography.labelSmall,
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 0.5,
    marginBottom: 2,
  },
  statusVal: {
    ...Typography.bodySmall,
    fontSize: 12,
    fontWeight: '700',
  },
  statusDivider: {
    width: 1,
    height: 22,
    backgroundColor: 'rgba(128, 128, 128, 0.25)',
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
