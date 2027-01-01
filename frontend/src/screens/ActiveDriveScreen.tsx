import React, { useEffect, useRef, useCallback, useState, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ScrollView,
  ActivityIndicator,
  Modal,
  Platform,
  Keyboard,
  Animated,
  LayoutAnimation,
  StatusBar,
  BackHandler,
  Image,
  AppState as RNAppState,
  useWindowDimensions,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { LinearGradient } from 'expo-linear-gradient';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import * as Location from 'expo-location';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RootStackParamList } from '../navigation/RootNavigator';
import { Typography, Spacing, BorderRadius } from '../utils/tokens';
import { statusTextColor, useTheme } from '../utils/theme';
import { useNotification } from '../context/NotificationContext';
import {
  useAppSelector,
  useAppDispatch,
  useChannel,
  broadcastDestinationSet,
  broadcastDestinationClear,
  broadcastSessionDecision,
  broadcastSessionDecisionAcked,
  broadcastRouteProposal,
  broadcastRouteDecision,
  broadcastNavigationStarted,
  broadcastNavigationStopped,
  broadcastNavigationEnded,
  mintMusicSeq,
  broadcastVibe,
  broadcastMessage,
  broadcastMusicPause,
  broadcastMusicResume,
  broadcastParticipantLeft,
  broadcastCodeRotated,
  broadcastCodeLockChanged,
  getClockOffsetMs,
} from '../context/AppContext';
import {
  GROUP_LOCATION_CONSENT_SHORT,
  formatParticipantDistance,
  isHostParticipant,
  otherParticipants,
  participantColor,
  seenColorIndex,
  participantFreshness,
  participantLastSeenLabel,
  participantPuckVisible as rosterPuckVisible,
  resolveSelectedParticipant,
  rosterSummary,
  distanceMetersBetween,
} from '../utils/participants';
import { calculateProximity } from '../utils/proximity';
import {
  rotateSessionCode,
  sendDriveDecision,
  sendSessionLeave,
  setCodeLocked,
} from '../services/sessionGroup';
import {
  canStandInExtend,
  clockLabel,
  driveEndInfo,
  shouldPromptExtend,
} from '../utils/driveLease';
import type { PuckData } from '../components/DriveMap';
import { supabase, authFetch } from '../services/supabaseClient';
import {
  clearActiveSession,
  saveJourneyIntent,
  getJourneyIntent,
  clearJourneyIntent,
  markPendingEnd,
  markPendingLeave,
} from '../services/sessionStorage';
import { sendSessionEnd } from '../services/sessionEnd';
import * as locationService from '../services/locationService';
import * as audioService from '../services/audioPlayerService';
import { playbackPathKind, startLeadMs } from '../services/music/syncTiming';

import DestinationModal from '../components/DestinationModal';
import MusicTab, { prefetchTopHits } from '../components/MusicTab';
import DriveMap from '../components/DriveMap';
import { useMapStyle } from '../components/MapActionBar';
import VibeOverlay, { VibeItem } from '../components/VibeOverlay';
import StatusSheet from '../components/StatusSheet';
import DriverVibeBar, {
  DRIVER_VIBE_BAR_HEIGHT,
  musicListBottomPadding,
  musicVibeBarBottomOffset,
  shouldShowMusicVibeBar,
} from '../components/DriverVibeBar';
import SessionContinuationModal from '../components/SessionContinuationModal';
import RouteProposalModal from '../components/RouteProposalModal';
import NavInviteModal from '../components/NavInviteModal';
import NotificationSettingsModal from '../components/NotificationSettingsModal';
import AppIcon, { IconName } from '../components/AppIcon';
import { setBannerTop } from '../utils/bannerTop';
import AppButton from '../components/AppButton';
import { shareSessionInvite } from '../utils/shareUtils';
import { musicSliceEqual } from '../utils/selectorStore';
import { useRenderCounter } from '../utils/renderCounter';
import {
  destinationSubtitle,
  partnerSubtitle,
  sageWashButton,
  ghostButton,
  badgeBelongsTo,
  driveMapHeight,
} from '../utils/driveScreenFormat';
import {
  invokeDriveTransport,
  dismissDriveNotification,
} from '../services/driveNotificationService';
import {
  formatDistanceDisplay,
} from '../utils/proximitySmoothing';
import {
  PartnerMapMode,
  createArrivalLatch,
  meetChipText,
  meetEntryBlock,
  navAfterDestinationChange,
  navAfterModeExit,
  partnerFreshness,
  partnerPuckVisible,
  driverStatusLine,
  PARTNER_STALE_MS,
  journeyTargetState,
  partnerModeControls,
  resolveBackAction,
  theirsChipText,
  theirsViewBannerText,
  theirsViewOnlyToast,
} from '../utils/partnerRoute';
import { finalApproach, navigateIconRotationDeg } from '../utils/heading';
import { createVibeRepeatGuard } from '../utils/vibeThrottle';
import { useDeviceHeading } from '../hooks/useDeviceHeading';
import { usePartnerRoute } from '../hooks/usePartnerRoute';
import { useTapGuard } from '../hooks/useTapGuard';
import { newEventId } from '../utils/eventId';
import {
  destinationAttributionLabel,
  destinationCooldownRemainingMs,
  dequeueVibeOverlay,
  enqueueVibeOverlay,
  proposalTally,
} from '../utils/groupSemantics';
import {
  isProposalExpired,
  isProposalObsolete,
  PROPOSAL_WINDOW_MS,
  matchProposedRoute,
  resolveSelectedRoute,
  routeIdentityForOption,
  type RouteIdentity,
} from '../utils/routeProposalMatch';
import { changeDestination } from '../services/destinationSave';
import { hasArrived, nextOffRouteSamples, OFF_ROUTE_M } from '../utils/navProgress';
import {
  formatNavDistance,
  guidanceView,
  navNotificationLine,
  nextPrompt,
} from '../utils/navGuidance';
import {
  loadVoiceGuidance,
  saveVoiceGuidance,
  speakGuidance,
  stopGuidance,
} from '../services/navSpeech';
import { setDriveNavigationLine } from '../services/driveNotificationService';
import { useKeepAwakeWhile } from '../hooks/useKeepAwakeWhile';

/** Guidance gets a position every second; this long without one is a loss. */
const GPS_LOST_MS = 10_000;

import {
  fetchDrivingRoute,
  hasMovedMaterially,
  cancelPendingRouteRequest,
  getRouteProgress,
  getDistanceMeters,
  consumePreferredRouteId,
  RouteResult,
  RouteOption,
  RouteProgress,
} from '../services/routingService';

export interface ActiveDriveScreenPreviewProps {
  forceConnected?: boolean;
  partnerName?: string;
  distanceMeters?: number;
  bearingDegrees?: number;
  elapsedSeconds?: number;
  destinationName?: string;
  myEtaMinutes?: number;
  partnerEtaMinutes?: number;
  initialTab?: ActiveTab;
}

type Props = {
  navigation: NativeStackNavigationProp<RootStackParamList, 'ActiveDrive'>;
  previewOverrides?: ActiveDriveScreenPreviewProps;
};

type ActiveTab = 'drive' | 'music';

/**
 * Self-ticking elapsed-drive clock. Isolated in its own component so the
 * 1-second interval re-renders only this tiny text node — previously the
 * interval lived in the screen body and re-rendered the entire drive
 * screen (and the hidden MusicTab) every second.
 */
function ElapsedClockText({
  activatedAt,
  style,
}: {
  activatedAt?: string | null;
  style?: any;
}): React.ReactElement {
  const [, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, []);
  const startTime = activatedAt ? new Date(activatedAt).getTime() : Date.now();
  const totalSecs = Math.max(0, Math.floor((Date.now() - startTime) / 1000));
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  return (
    <Text style={style}>
      {`${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`}
    </Text>
  );
}

/**
 * DriveMusicMiniPlayer (PR #39) — artwork/title/synced state with
 * prev/play-pause/next, wired to the same transport handlers the
 * drive notification uses. Memoised on primitive props only: the
 * screen re-renders on its freshness tick and music position, but
 * this card re-renders only when the track or play state changes.
 */
const DriveMusicMiniPlayer = React.memo(function DriveMusicMiniPlayer(props: {
  title: string;
  subtitle: string;
  thumbnail: string;
  isPlaying: boolean;
  isDark: boolean;
  surface: string;
  line: string;
  onOpen: () => void;
  onToggle: () => void;
  onPrevious: () => void;
  onNext: () => void;
}) {
  return (
    <View
      style={[
        styles.miniPlayerCard,
        { backgroundColor: props.surface, borderColor: props.line },
      ]}
    >
      <TouchableOpacity
        onPress={props.onOpen}
        activeOpacity={0.85}
        style={styles.miniPlayerMain}
        accessibilityRole="button"
        accessibilityLabel={`Now playing ${props.title}. Open music player`}
      >
        {props.thumbnail ? (
          <Image
            source={{ uri: props.thumbnail }}
            style={styles.miniPlayerArtwork}
            resizeMode="cover"
            accessibilityIgnoresInvertColors
          />
        ) : (
          <View style={[styles.miniPlayerArtwork, styles.miniPlayerArtworkFallback]}>
            <AppIcon name="music" size={20} color="#FFFFFF" />
          </View>
        )}
        <View style={{ flex: 1, marginLeft: 12 }}>
          <Text
            style={[styles.miniPlayerTitle, { color: props.isDark ? '#FFFFFF' : '#0A1230' }]}
            numberOfLines={1}
          >
            {props.title}
          </Text>
          <Text
            style={[styles.miniPlayerSub, { color: props.isDark ? '#93A3C4' : '#6B7391' }]}
            numberOfLines={1}
          >
            {props.subtitle}
          </Text>
        </View>
      </TouchableOpacity>
      <TouchableOpacity
        onPress={props.onPrevious}
        style={styles.miniPlayerBtn}
        hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
        accessibilityRole="button"
        accessibilityLabel="Previous track"
      >
        <AppIcon name="previous" size={19} color={props.isDark ? '#DBE7FF' : '#0A1230'} />
      </TouchableOpacity>
      <TouchableOpacity
        onPress={props.onToggle}
        style={[
          styles.miniPlayerPlayBtn,
          props.isDark
            ? null
            : { backgroundColor: '#0A1230' },
        ]}
        accessibilityRole="button"
        accessibilityLabel={props.isPlaying ? 'Pause music' : 'Play music'}
      >
        <AppIcon
          name={props.isPlaying ? 'pause' : 'play'}
          size={17}
          color={props.isDark ? '#0A1230' : '#FFFFFF'}
        />
      </TouchableOpacity>
      <TouchableOpacity
        onPress={props.onNext}
        style={styles.miniPlayerBtn}
        hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
        accessibilityRole="button"
        accessibilityLabel="Next track"
      >
        <AppIcon name="next" size={19} color={props.isDark ? '#DBE7FF' : '#0A1230'} />
      </TouchableOpacity>
    </View>
  );
});

export default function ActiveDriveScreen({ navigation, previewOverrides }: Props): React.ReactElement {
  const { colors, isDark, toggleTheme } = useTheme();
  const { height: windowHeight } = useWindowDimensions();
  const sageBtn = sageWashButton(isDark);
  const ghostBtn = ghostButton(isDark);
  const insets = useSafeAreaInsets();

  useRenderCounter('ActiveDriveScreen');
  // PR #41 narrow subscriptions: this screen legitimately needs
  // location/partner slices for the map, but music position ticks
  // (~2x/sec) and unrelated dispatches must not re-render it (and
  // through it, the kept-alive MusicTab). appState is reassembled
  // from slices so the body below is unchanged.
  const musicSlice = useAppSelector((state) => state.music, musicSliceEqual);
  const sessionSlice = useAppSelector((state) => state.session);
  const partnerSlice = useAppSelector((state) => state.partner);
  const participantsSlice = useAppSelector((state) => state.participants);
  const selectedParticipantIdSlice = useAppSelector(
    (state) => state.selectedParticipantId
  );
  const partnerLocationSlice = useAppSelector((state) => state.partnerLocation);
  const partnerLastFixAtSlice = useAppSelector((state) => state.partnerLastFixAt);
  const connectionQualitySlice = useAppSelector((state) => state.connectionQuality);
  const gpsWeakSlice = useAppSelector((state) => state.gpsWeak);
  const myLocationSlice = useAppSelector((state) => state.myLocation);
  const myDestinationSlice = useAppSelector((state) => state.myDestination);
  const lastVibeSlice = useAppSelector((state) => state.lastVibe);
  const routeProposalSlice = useAppSelector((state) => state.routeProposal);
  const routeProposalQueueSlice = useAppSelector(
    (state) => state.routeProposalQueue
  );
  const outgoingRouteProposalSlice = useAppSelector(
    (state) => state.outgoingRouteProposal
  );
  const destinationServerVersion = useAppSelector(
    (state) => state.destinationServerVersion
  );
  const destinationLastChangeSlice = useAppSelector(
    (state) => state.destinationLastChange
  );
  const navInviteSlice = useAppSelector((state) => state.navInvite);
  const userSlice = useAppSelector((state) => state.user);
  const acceptedRouteSlice = useAppSelector(
    (state) => state.acceptedAlternativeRoute
  );
  const appState = {
    music: musicSlice,
    session: sessionSlice,
    partner: partnerSlice,
    participants: participantsSlice,
    selectedParticipantId: selectedParticipantIdSlice,
    partnerLocation: partnerLocationSlice,
    partnerLastFixAt: partnerLastFixAtSlice,
    connectionQuality: connectionQualitySlice,
    gpsWeak: gpsWeakSlice,
    myLocation: myLocationSlice,
    myDestination: myDestinationSlice,
    lastVibe: lastVibeSlice,
    routeProposal: routeProposalSlice,
    routeProposalQueue: routeProposalQueueSlice,
    outgoingRouteProposal: outgoingRouteProposalSlice,
    destinationLastChange: destinationLastChangeSlice,
    navInvite: navInviteSlice,
    user: userSlice,
    acceptedAlternativeRoute: acceptedRouteSlice,
  };
  const dispatch = useAppDispatch();
  const channel = useChannel();
  const { notify, registerNavigationHandler } = useNotification();

  const [activeTab, setActiveTab] = useState<ActiveTab>(previewOverrides?.initialTab ?? 'drive');
  const isYouTubeSongActive = Boolean(
    appState.music.currentSong &&
      (appState.music.currentSong.source === 'youtube' || appState.music.currentSong.youtubeVideoId)
  );
  const hasActiveSong = Boolean(appState.music.currentSong);
  const [hasVisitedMusicTab, setHasVisitedMusicTab] = useState(
    (previewOverrides?.initialTab ?? 'drive') === 'music' || isYouTubeSongActive || hasActiveSong
  );
  // Keep MusicTab (and thus YouTubePlayerHost + drive notification transport handlers)
  // mounted whenever the user visits Music OR any track becomes current (e.g. invite
  // accepted while on Drive tab), so playback and shade controls always work immediately.
  useEffect(() => {
    if (activeTab === 'music' || isYouTubeSongActive || hasActiveSong) {
      setHasVisitedMusicTab(true);
    }
  }, [activeTab, isYouTubeSongActive, hasActiveSong]);
  const tabAnim = useRef(new Animated.Value(previewOverrides?.initialTab === 'music' ? 1 : 0)).current;

  useEffect(() => {
    Animated.spring(tabAnim, {
      toValue: activeTab === 'drive' ? 0 : 1,
      damping: 22,
      stiffness: 260,
      mass: 0.8,
      useNativeDriver: true,
    }).start();
  }, [activeTab]);
  const [destModalOpen, setDestModalOpen] = useState(false);
  const [statusSheetOpen, setStatusSheetOpen] = useState(false);
  // One opener for both tabs' quick bars (PR-6). Setting the same
  // boolean true twice is a no-op, so a double-tap on "More"
  // cannot stack sheets; the sheet itself is screen-level below.
  const openStatusSheet = useCallback(() => setStatusSheetOpen(true), []);
  // Pinned-above-dock placement for the Music copy of the bar
  // (PR-6). Memoised on the inset so the memoised bar does not
  // re-render with this screen's GPS/freshness ticks.
  const musicVibeBarStyle = useMemo(
    () => ({
      position: 'absolute' as const,
      left: 0,
      right: 0,
      bottom: musicVibeBarBottomOffset(insets.bottom),
      // Above the dock container (zIndex 100): its 120-high
      // gradient scrim would otherwise paint over the bar's lower
      // half. The bar never overlaps the dock pill itself (8 gap),
      // and the StatusSheet overlay (zIndex 1000) still covers it.
      zIndex: 110,
      elevation: 7,
    }),
    [insets.bottom]
  );
  const [isNavigating, setIsNavigating] = useState(false);
  const [navMinimized, setNavMinimized] = useState(false);
  // Partner map mode (PR #33): ONE journey state — 'meet' makes the
  // partner my destination (or via-stop), 'theirs' overlays their
  // route, 'none' is the direct journey. Navigation consumes this
  // same value, so chip/line/HUD/voice can never disagree (D1).
  const [partnerMapMode, setPartnerMapMode] = useState<PartnerMapMode>('none');
  const [partnerSheetOpen, setPartnerSheetOpen] = useState(false);
  const [appActive, setAppActive] = useState(RNAppState.currentState === 'active');
  const [locationDenied, setLocationDenied] = useState(false);
  useEffect(() => {
    const sub = RNAppState.addEventListener('change', (next) => {
      setAppActive(next === 'active');
    });
    return () => sub.remove();
  }, []);
  // Freshness tick: staleness must advance even when nothing else
  // re-renders (stationary me + dead partner, audit D3). 1s while a
  // partner journey is on screen (arrival latch), 5s otherwise.
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    const period = partnerMapMode !== 'none' || isNavigating ? 1000 : 5000;
    const id = setInterval(() => setNowTick(Date.now()), period);
    return () => clearInterval(id);
  }, [partnerMapMode, isNavigating]);
  // No fix for a while: is location switched off on this phone?
  const [locationOff, setLocationOff] = useState(false);
  const fixIsOld =
    !!appState.session &&
    nowTick - (appState.myLocation?.updatedAtMs ?? 0) > PARTNER_STALE_MS;
  useEffect(() => {
    if (!fixIsOld) {
      setLocationOff(false);
      return;
    }
    let gone = false;
    Location.hasServicesEnabledAsync()
      .then((on) => {
        if (!gone) setLocationOff(!on);
      })
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, [fixIsOld, nowTick]);
  const [endConfirmOpen, setEndConfirmOpen] = useState(false);
  const [ending, setEnding] = useState(false);
  const endingRef = useRef(false);
  const hadSessionRef = useRef(Boolean(appState.session));
  useEffect(() => {
    if (appState.session) {
      hadSessionRef.current = true;
    } else if (hadSessionRef.current && !previewOverrides && !endingRef.current) {
      // Session was ended remotely (partner end_now, heartbeat ended/404/410, or timeout):
      // exit ActiveDrive cleanly instead of stranding the partner on "Drive code: ------".
      hadSessionRef.current = false;
      navigation.reset({
        index: 0,
        routes: [{ name: 'Home' }],
      });
    }
  }, [appState.session, previewOverrides, navigation]);

  const [copiedCodeToast, setCopiedCodeToast] = useState(false);
  const copyToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (copyToastTimerRef.current) clearTimeout(copyToastTimerRef.current);
    };
  }, []);
  const [notificationSettingsVisible, setNotificationSettingsVisible] = useState(false);
  const [selectedRouteId, setSelectedRouteId] = useState<string | null>(null);
  // Vibe overlay queue (max 3, coalescing repeats): head shows,
  // the rest wait — four senders cannot stack four pills.
  const [vibeQueue, setVibeQueue] = useState<readonly VibeItem[]>([]);
  const activeVibe = vibeQueue[0] ?? null;
  const enqueueVibe = useCallback((item: VibeItem) => {
    setVibeQueue((q) => enqueueVibeOverlay(q, item));
  }, []);

  // ── Turn-by-turn navigation state ──────────────────────────────────────────
  // Real step tracking over the locked route (previously "Start Navigation" only
  // tilted the camera and showed step 0 of a constantly re-fetched route).
  const [navProgress, setNavProgress] = useState<RouteProgress | null>(null);
  const [navArrived, setNavArrived] = useState(false);
  const [navOffRoute, setNavOffRoute] = useState(false);
  const [navVoiceEnabled, setNavVoiceEnabled] = useState(true);
  useEffect(() => {
    void loadVoiceGuidance().then(setNavVoiceEnabled);
  }, []);
  useKeepAwakeWhile(isNavigating && !navArrived && appActive, 'pd-navigation');
  const navSpokenRef = useRef({ far: -1, near: -1 });
  const offRouteSamplesRef = useRef(0);
  const rerouteSpokenRef = useRef(false);
  const navAlongRef = useRef(0);
  const navArrivedRef = useRef(false);
  const rerouteCooldownRef = useRef(0);

  // Warm the music trending caches as soon as the drive screen opens:
  // the Music tab mounts lazily on first visit, and its first open
  // used to pay the whole trending fetch then. Prefetching here (and
  // persisting the lists) means the tab usually renders instantly.
  useEffect(() => {
    void prefetchTopHits();
  }, []);

  // Latest location in a ref so mount-only effects can read it without
  // subscribing to every GPS tick.
  const myLocationRef = useRef(appState.myLocation);
  useEffect(() => {
    myLocationRef.current = appState.myLocation;
  }, [appState.myLocation]);

  // Auto-acquire current location if not yet populated so map renders instantly.
  // MOUNT-ONLY: this effect previously depended on appState.myLocation, so it
  // re-ran on EVERY watcher tick and issued a fresh one-shot GPS request each
  // time — a self-sustaining one-shot loop that made the Android status-bar
  // location icon blink for the entire drive.
  const autoAcquireDoneRef = useRef(false);
  useEffect(() => {
    if (autoAcquireDoneRef.current) return;
    autoAcquireDoneRef.current = true;
    let mounted = true;
    (async () => {
      try {
        const hasPermission = await locationService.requestLocationPermission();
        if (!hasPermission && mounted) setLocationDenied(true);
        if (hasPermission && mounted) {
          // 1. Fast path: check last known position for instant rendering
          const lastLoc = await Location.getLastKnownPositionAsync().catch(() => null);
          if (mounted && lastLoc?.coords) {
            dispatch({
              type: 'SET_MY_LOCATION',
              payload: {
                latitude: lastLoc.coords.latitude,
                longitude: lastLoc.coords.longitude,
              },
            });
          }

          // 2. High accuracy fresh location (GPS provider)
          const loc = await Location.getCurrentPositionAsync({
            accuracy: Location.Accuracy.High,
          }).catch(() => null);
          if (mounted && loc?.coords) {
            dispatch({
              type: 'SET_MY_LOCATION',
              payload: {
                latitude: loc.coords.latitude,
                longitude: loc.coords.longitude,
              },
            });
          }
        }
      } catch (err) {
        console.warn('[ActiveDrive] location init error:', err);
      }
    })();

    // No fabricated fallback position (PR #33, audit D12): a slow or
    // denied GPS used to dispatch hardcoded Pune coordinates as my
    // location, and meet/my-route then quoted confident ETAs from a
    // city the user may not be in. myLocation stays null and the
    // acquiring/denied overlay tells the truth until a real fix.
    return () => {
      mounted = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dispatch]);

  // Temporary partner status display (20s dissolve)
  const [partnerStatus, setPartnerStatus] = useState<{
    emoji: string;
    fromUserId?: string | null;
  } | null>(null);
  const statusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (statusTimerRef.current) clearTimeout(statusTimerRef.current);
      // Queued voice must not speak after leaving the drive (L6).
      stopGuidance();
    };
  }, []);

  // Keyboard visibility tracking to prevent bottom dock from obscuring search / inputs
  const [isKeyboardVisible, setIsKeyboardVisible] = useState(false);

  useEffect(() => {
    const showSub = Keyboard.addListener(
      Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow',
      () => setIsKeyboardVisible(true)
    );
    const hideSub = Keyboard.addListener(
      Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide',
      () => setIsKeyboardVisible(false)
    );

    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, []);

  // Register interactive notification tap handler
  useEffect(() => {
    return registerNavigationHandler((target) => {
      if (target === 'music') {
        setActiveTab('music');
      } else if (target === 'drive') {
        setActiveTab('drive');
      }
    });
  }, [registerNavigationHandler]);

  // Drive Elapsed Timer lives in <ElapsedClockText> (see below the imports):
  // it ticks inside its own tiny component so the 1s clock no longer
  // re-renders this entire screen every second.

  // ── Group roster (Phase 2) ────────────────────────────────────
  // The selected member becomes the effective "partner" for the
  // card, meet-one and their-route journeys; everyone else renders
  // as roster chips/rows/pucks. With no selection (or the legacy
  // partner selected) this is exactly the 2-driver behaviour.
  const myUserId = appState.user?.id ?? null;
  const rosterOthers = useMemo(
    () => otherParticipants(appState.participants, myUserId),
    [appState.participants, myUserId]
  );
  const isGroupDrive =
    (appState.session?.maxParticipants ?? 2) > 2 || rosterOthers.length > 1;
  const isHost =
    !!myUserId &&
    (isHostParticipant(appState.participants, myUserId) ||
      appState.session?.hostId === myUserId);
  const selectedRecord = resolveSelectedParticipant(
    appState.participants,
    appState.selectedParticipantId,
    myUserId
  );
  const selectedIsLegacyPartner =
    !selectedRecord || selectedRecord.userId === partnerSlice?.id;
  const effectivePartner = useMemo(
    () =>
      selectedIsLegacyPartner || !selectedRecord
        ? partnerSlice
        : {
            id: selectedRecord.userId,
            displayName: selectedRecord.displayName,
            isConnected:
              participantFreshness(selectedRecord, Date.now()) !== 'offline' &&
              participantFreshness(selectedRecord, Date.now()) !== 'none',
            proximity:
              appState.myLocation && selectedRecord.location
                ? calculateProximity(
                    appState.myLocation.latitude,
                    appState.myLocation.longitude,
                    selectedRecord.location.latitude,
                    selectedRecord.location.longitude
                  )
                : selectedRecord.proximity,
            lastSeen: selectedRecord.lastFixAt,
            location: selectedRecord.location,
            locationMocked: selectedRecord.locationMocked,
          },
    [selectedIsLegacyPartner, selectedRecord, partnerSlice, appState.myLocation]
  );
  const selectedColor = selectedRecord
    ? participantColor(selectedRecord, {
        isLegacyPartner: selectedIsLegacyPartner,
        isDark,
      })
    : undefined;

  // Partner distance comes from AppContext's accuracy-aware smoothed
  // positions — the screen used to 3-sample-average it AGAIN (two
  // smoothers in series, audit redundancy #8). One smoother now.
  const rawDistance = effectivePartner?.proximity?.distanceMeters ?? null;

  // Theme is the person's choice: connecting a partner never
  // switches it (design audit decision 1, 2026-12-30).

  // Incoming vibes join the overlay queue (max 3, coalescing);
  // sender name/colour were roster-derived in AppContext.
  const lastEnqueuedVibeIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (appState.lastVibe && appState.lastVibe.id !== lastEnqueuedVibeIdRef.current) {
      lastEnqueuedVibeIdRef.current = appState.lastVibe.id;
      enqueueVibe({
        id: appState.lastVibe.id || String(Date.now()),
        type: appState.lastVibe.type || (appState.lastVibe.message ? 'message' : 'vibe'),
        emoji: appState.lastVibe.emoji,
        message: appState.lastVibe.message,
        fromName: appState.lastVibe.fromName || (previewOverrides?.partnerName ?? appState.partner?.displayName ?? 'Partner'),
        fromUserId: appState.lastVibe.fromUserId,
        fromColorIndex: seenColorIndex(
          appState.lastVibe.fromColorIndex,
          appState.lastVibe.fromUserId,
          partnerSlice?.id
        ),
        targetedAtMe: appState.lastVibe.targetedAtMe,
      });

      setPartnerStatus({
        emoji: appState.lastVibe.emoji || '✨',
        fromUserId: appState.lastVibe.fromUserId,
      });
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});

      if (statusTimerRef.current) clearTimeout(statusTimerRef.current);
      statusTimerRef.current = setTimeout(() => {
        setPartnerStatus(null);
      }, 20000);
    }
  }, [appState.lastVibe, previewOverrides?.partnerName, appState.partner?.displayName, enqueueVibe]);

  // Ergonomic driver quick-vibe send handler. PR #34: returns
  // whether the broadcast was accepted so the vibes sheet can close
  // immediately and reopen + toast if the send actually failed.
  // The "You" overlay stays optimistic (it is the send
  // confirmation), but it no longer shows when there is no channel
  // to send on at all.
  const vibeRepeatRef = useRef(createVibeRepeatGuard());
  const handleSendDriverVibe = useCallback(
    async (
      emoji: string,
      _label: string,
      targetUserId?: string | null
    ): Promise<boolean> => {
      // Send-side cooldown: rapid-fire taps on one vibe used to
      // buzz the partner's phone once per tap. Only that repeat is
      // held back; the receiver limits bursts of different vibes.
      // A tap inside the cooldown counts as accepted (a vibe just
      // went out; its overlay is the confirmation), so the sheet
      // still closes instead of erroring.
      const nowMs = Date.now();
      if (vibeRepeatRef.current.isRepeat(emoji, targetUserId ?? null, nowMs)) return true;
      if (!channel) return false;
      vibeRepeatRef.current.sent(emoji, targetUserId ?? null, nowMs);
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      // No sound on send — the vibe cue plays only on the receiving
      // device (AppContext vibe handlers). Haptics remain as send feedback.
      const targetName = targetUserId
        ? rosterOthers.find((r) => r.userId === targetUserId)?.displayName
        : null;
      enqueueVibe({
        id: String(Date.now()),
        type: 'vibe',
        emoji,
        fromName: targetName ? `You → ${targetName}` : 'You',
        fromUserId: appState.user?.id,
      });
      try {
        const result = await broadcastVibe(channel, emoji, appState.user?.displayName || 'Driver', undefined, appState.user?.id, targetUserId);
        if (result !== 'ok') {
          // Let an immediate retry through instead of eating it in
          // the cooldown of a vibe that never landed.
          vibeRepeatRef.current.failed(emoji, targetUserId ?? null);
          return false;
        }
        return true;
      } catch {
        vibeRepeatRef.current.failed(emoji, targetUserId ?? null);
        return false;
      }
    },
    [channel, appState.user?.displayName, appState.user?.id, rosterOthers, enqueueVibe]
  );

  // The quick bar has no sheet to reopen, so a refused send says so.
  const handleQuickVibeFailed = useCallback(() => {
    notify({
      id: `vibe-send-failed-${Date.now()}`,
      title: "Couldn't send",
      message: "Your vibe didn't go out. Check the connection and tap again.",
      type: 'network',
      priority: 'high',
      duration: 4000,
    });
  }, [notify]);

  // Custom text message send handler (same PR #34 contract).
  const handleSendCustomMessage = useCallback(
    async (
      message: string,
      emoji?: string,
      targetUserId?: string | null
    ): Promise<boolean> => {
      if (!channel) return false;
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      // No sound on send — receiver-only cue (see handleSendDriverVibe).
      const targetName = targetUserId
        ? rosterOthers.find((r) => r.userId === targetUserId)?.displayName
        : null;
      enqueueVibe({
        id: String(Date.now()),
        type: 'message',
        emoji: emoji || '💬',
        message,
        fromName: targetName ? `You → ${targetName}` : 'You',
        fromUserId: appState.user?.id,
      });
      try {
        const result = await broadcastMessage(channel, message, appState.user?.displayName || 'Driver', emoji, appState.user?.id, targetUserId);
        return result === 'ok';
      } catch {
        return false;
      }
    },
    [channel, appState.user?.displayName, appState.user?.id, rosterOthers, enqueueVibe]
  );

  // Quick Play/Pause control from the Drive Tab Live Audio Capsule
  const driveResumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // PR-4: transport double-tap must not pause+resume (or resume
  // twice) while the first toggle is still settling.
  const transportGuard = useTapGuard();
  useEffect(() => {
    return () => {
      if (driveResumeTimerRef.current) {
        clearTimeout(driveResumeTimerRef.current);
        driveResumeTimerRef.current = null;
      }
    };
  }, []);
  const toggleDriveMusicPlayPauseInner = useCallback(async () => {
    const song = appState.music.currentSong;
    if (!song) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    try {
      if (appState.music.isPlaying) {
        if (driveResumeTimerRef.current) {
          clearTimeout(driveResumeTimerRef.current);
          driveResumeTimerRef.current = null;
        }
        await audioService.pauseAudio();
        const nextSeq = mintMusicSeq(appState.music.eventSeq);
        dispatch({ type: 'SET_PLAYING', payload: false });
        dispatch({ type: 'SET_MUSIC_EVENT_SEQ', payload: nextSeq });
        const pos = await audioService.getPosition();
        if (channel && appState.user) {
          broadcastMusicPause(
            channel,
            pos,
            appState.user.displayName || 'Driver',
            song.id,
            appState.music.tickAuthorityUserId ?? appState.user.id,
            appState.user.id,
            appState.music.activeEventId || undefined,
            nextSeq,
            appState.session?.id,
            getClockOffsetMs()
          );
        }
      } else {
        const activeTrack = audioService.getActiveTrack();
        if (!activeTrack || activeTrack.songId !== song.id || activeTrack.status === 'error') {
          setActiveTab('music');
          return;
        }
        const nextSeq = mintMusicSeq(appState.music.eventSeq);
        const pos = await audioService.getPosition();
        const eventId = newEventId('music-res');
        const clockOffset = getClockOffsetMs();

        if (
          channel &&
          appState.user &&
          (appState.partner?.isConnected || rosterOthers.length > 0)
        ) {
          // 900ms: broadcast delivery + partner start lead (see
          // MusicTab resume margin); local timer pre-fires by ours.
          const resumeMarginMs = 900;
          const startAtServerMs = Date.now() + clockOffset + resumeMarginMs;
          dispatch({
            type: 'SET_TICK_AUTHORITY',
            payload: appState.music.tickAuthorityUserId || appState.user.id,
          });
          dispatch({ type: 'SET_MUSIC_EVENT_SEQ', payload: nextSeq });
          dispatch({ type: 'SET_ACTIVE_EVENT_ID', payload: eventId });
          dispatch({ type: 'SET_SYNC_STATUS', payload: 'synced' });
          broadcastMusicResume(
            channel,
            pos,
            appState.user.displayName || 'Driver',
            song.id,
            appState.music.tickAuthorityUserId || appState.user.id,
            appState.user.id,
            eventId,
            nextSeq,
            appState.session?.id,
            clockOffset,
            startAtServerMs
          );
          if (driveResumeTimerRef.current) clearTimeout(driveResumeTimerRef.current);
          const stopEpoch = audioService.getStopEpoch();
          driveResumeTimerRef.current = setTimeout(async () => {
            driveResumeTimerRef.current = null;
            // Another car paused before the shared resume moment.
            if (audioService.getStopEpoch() !== stopEpoch) return;
            const resumed = await audioService.resumeAudio();
            if (audioService.getStopEpoch() !== stopEpoch) return;
            if (!resumed) {
              setActiveTab('music');
              return;
            }
            dispatch({ type: 'SET_PLAYING', payload: true });
          }, Math.max(
            0,
            resumeMarginMs - startLeadMs(playbackPathKind(audioService.getActiveTrack()))
          ));
        } else {
          const stopEpoch = audioService.getStopEpoch();
          const resumed = await audioService.resumeAudio();
          if (audioService.getStopEpoch() !== stopEpoch) return;
          if (!resumed) {
            setActiveTab('music');
            return;
          }
          dispatch({ type: 'SET_PLAYING', payload: true });
          dispatch({ type: 'SET_MUSIC_EVENT_SEQ', payload: nextSeq });
          if (channel && appState.user) {
            dispatch({ type: 'SET_ACTIVE_EVENT_ID', payload: eventId });
            broadcastMusicResume(
              channel,
              pos,
              appState.user.displayName || 'Driver',
              song.id,
              appState.music.tickAuthorityUserId || appState.user.id,
              appState.user.id,
              eventId,
              nextSeq,
              appState.session?.id,
              clockOffset
            );
          }
        }
      }
    } catch {
      setActiveTab('music');
    }
  }, [appState.music, appState.user, appState.session?.id, appState.partner?.isConnected, channel, dispatch]);

  const handleToggleDriveMusicPlayPause = useCallback(async () => {
    if (!appState.music.currentSong) return;
    if (!transportGuard.tryAcquire('drive-transport')) return;
    try {
      await toggleDriveMusicPlayPauseInner();
    } finally {
      transportGuard.release('drive-transport');
    }
  }, [appState.music.currentSong, transportGuard, toggleDriveMusicPlayPauseInner]);

  // Copy drive code handler
  const handleCopyCode = useCallback(async () => {
    if (appState.session?.code) {
      await Clipboard.setStringAsync(appState.session.code);
      setCopiedCodeToast(true);
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      if (copyToastTimerRef.current) clearTimeout(copyToastTimerRef.current);
      copyToastTimerRef.current = setTimeout(() => setCopiedCodeToast(false), 2000);
    }
  }, [appState.session?.code]);

  // Share session invite
  const handleShareInvite = useCallback(() => {
    if (!appState.session?.code) return;
    shareSessionInvite({
      code: appState.session.code,
      senderName: appState.user?.displayName || 'Driver',
    });
  }, [appState.session?.code, appState.user?.displayName]);

  // End drive confirmed handler — INSTANT (PR #45). Tap → Home
  // never waits on network: the old handler awaited the acked
  // partner broadcast (with retry) and local cleanup before
  // navigating, so ending felt like it hung for moments.
  const handleConfirmEndDrive = useCallback(() => {
    if (endingRef.current) return;
    endingRef.current = true;
    setEnding(true);
    setEndConfirmOpen(false);
    // Capture everything the background chain needs BEFORE state
    // clears; CLEAR_SESSION does not tear the channel down, so the
    // acked end decision still reaches the partner.
    const endingChannel = channel;
    const endingSessionId = appState.session?.id;
    const endingName = appState.user?.displayName || 'Driver';
    const endingUserId = appState.user?.id;
    const endedAt = new Date().toISOString();

    // Nothing meet/nav-related outlives the drive (case #11).
    cancelPendingRouteRequest();
    stopGuidance();
    void clearJourneyIntent();
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {});
    // Notification dies with the tap, not after cleanup.
    dismissDriveNotification();
    // Durable first: if the app is killed before the background PATCH
    // lands, next launch re-sends it and refuses to restore this drive.
    const pendingEndMarked = endingSessionId
      ? markPendingEnd({ sessionId: endingSessionId, endedAt })
      : Promise.resolve();

    // Background chain, started synchronously, never awaited by UI:
    //  1. acked partner end decision (bounded: ack timeout + 1 retry)
    //  2. F3 order preserved: background location task fully dead
    //     BEFORE the persisted session is cleared, or it can
    //     resurrect location rows after the drive ends
    //  3. audio unload, then backend end PATCH
    void (async () => {
      const partnerNotified = endingChannel
        ? broadcastSessionDecisionAcked(
            endingChannel,
            'end_now',
            endedAt,
            endedAt,
            endedAt,
            undefined,
            endingName,
            endingUserId
          ).catch(() => false)
        : Promise.resolve(false);
      const localCleanup = (async () => {
        await locationService.stopLocationTracking().catch(() => {});
        // Scoped: a drive started/joined from Home while this chain
        // was still running owns the stored context now.
        await clearActiveSession(endingSessionId).catch(() => {});
      })();
      await Promise.allSettled([
        partnerNotified,
        localCleanup,
        audioService.unloadAudio(),
      ]);
      if (endingSessionId) {
        await pendingEndMarked;
        // PATCH /end; clears the pending-end marker on a terminal reply.
        await sendSessionEnd(endingSessionId);
      }
    })();

    // Home NOW — same frame as the tap.
    dispatch({ type: 'CLEAR_SESSION' });
    navigation.reset({
      index: 0,
      routes: [{ name: 'Home' }],
    });
  }, [channel, appState.session?.id, appState.user?.displayName, appState.user?.id, dispatch, navigation]);

  // Leave a group drive — others continue. Same instant-Home shape
  // as end-drive: durable pending-leave marker first, broadcast
  // wake-up, local cleanup, then POST /leave in the background
  // (single-flight in sessionGroup; marker cleared on a terminal
  // reply, re-sent on next launch if the app dies first).
  const handleLeaveDrive = useCallback(() => {
    if (endingRef.current) return;
    endingRef.current = true;
    setEnding(true);
    setEndConfirmOpen(false);
    const leavingChannel = channel;
    const leavingSessionId = appState.session?.id;
    const leavingName = appState.user?.displayName || 'Driver';
    const leavingUserId = appState.user?.id;
    cancelPendingRouteRequest();
    stopGuidance();
    void clearJourneyIntent();
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {});
    dismissDriveNotification();
    const pendingLeaveMarked = leavingSessionId
      ? markPendingLeave({
          sessionId: leavingSessionId,
          leftAt: new Date().toISOString(),
        })
      : Promise.resolve();
    void (async () => {
      if (leavingChannel) {
        broadcastParticipantLeft(leavingChannel, leavingUserId, leavingName);
      }
      await locationService.stopLocationTracking().catch(() => {});
      await clearActiveSession(leavingSessionId).catch(() => {});
      await audioService.unloadAudio().catch(() => {});
      if (leavingSessionId) {
        await pendingLeaveMarked;
        await sendSessionLeave(leavingSessionId);
      }
    })();
    dispatch({ type: 'CLEAR_SESSION' });
    navigation.reset({
      index: 0,
      routes: [{ name: 'Home' }],
    });
  }, [channel, appState.session?.id, appState.user?.displayName, appState.user?.id, dispatch, navigation]);

  // ── One journey (PR #33, audit §4) ────────────────────────────────
  // Direct (my route to destination), meet (my route to/via partner)
  // or theirs (partner's route overlay) — derived once, consumed by
  // chip, map line, camera, HUD, voice and arrival alike.
  const { myLocation, myDestination } = appState;
  const partner = effectivePartner;
  const [myRoute, setMyRoute] = useState<RouteResult | null>(null);
  // Destination myRoute was fetched FOR. Numbers/geometry from a
  // route whose tag no longer matches are never presented as the
  // current journey (D4) — the UI says "Updating…" instead.
  const [myRouteDest, setMyRouteDest] = useState<{ lat: number; lng: number } | null>(null);
  const myRouteTagCurrent =
    !!myDestination && !!myRouteDest &&
    myRouteDest.lat === myDestination.lat && myRouteDest.lng === myDestination.lng;

  // Corridor identity of the last deliberately selected route.
  // Fingerprint ids change when the origin moves, so after a refetch
  // the selection is re-matched by corridor (major roads) instead of
  // silently falling back to the primary — the accepted/proposed
  // route reverting to "old" on the next 50 m refetch.
  const lastSelectedIdentityRef = useRef<RouteIdentity | null>(null);
  const selectedRouteOption = useMemo(
    () =>
      resolveSelectedRoute(
        myRoute?.alternatives,
        selectedRouteId,
        lastSelectedIdentityRef.current
      ),
    [myRoute?.alternatives, selectedRouteId]
  );

  // Reset route selection whenever destination changes
  useEffect(() => {
    setSelectedRouteId(null);
    lastSelectedIdentityRef.current = null;
  }, [myDestination?.lat, myDestination?.lng]);

  const lastRouteFetchRef = useRef<{ lat: number; lng: number; destLat: number; destLng: number } | null>(null);
  const forceRouteRefetchRef = useRef(true);
  const myRouteGenerationRef = useRef(0);
  const routeFetchInputsRef = useRef({ myLocation, myDestination });
  useEffect(() => {
    routeFetchInputsRef.current = { myLocation, myDestination };
  }, [myLocation, myDestination]);

  // Returns the fetch promise so "Keep New Route" can await one
  // fresh alternatives fetch and retry matching before giving up.
  const fetchRouteNow = useCallback((quick = false): Promise<RouteResult | null> => {
    const loc = routeFetchInputsRef.current.myLocation;
    const dest = routeFetchInputsRef.current.myDestination;
    if (!loc || !dest) return Promise.resolve(null);
    lastRouteFetchRef.current = {
      lat: loc.latitude,
      lng: loc.longitude,
      destLat: dest.lat,
      destLng: dest.lng,
    };
    forceRouteRefetchRef.current = false;
    const generation = ++myRouteGenerationRef.current;
    return fetchDrivingRoute(
      loc,
      { latitude: dest.lat, longitude: dest.lng },
      { purpose: 'destination', quick }
    )
      .then((res) => {
        if (generation !== myRouteGenerationRef.current) return null;
        if (res) {
          setMyRoute(res);
          setMyRouteDest({ lat: dest.lat, lng: dest.lng });
          const preferredId = consumePreferredRouteId();
          const preferred = preferredId
            ? res.alternatives?.find((r) => r.id === preferredId)
            : undefined;
          if (preferred) {
            setSelectedRouteId(preferred.id);
            lastSelectedIdentityRef.current = routeIdentityForOption(
              preferred,
              dest.name
            );
          }
        }
        return res;
      })
      .catch(() => null);
  }, []);

  useEffect(() => {
    if (!myDestination) {
      // Destination cleared (any source): the direct journey is gone.
      // Cancel in-flight, drop the route — never guide to nowhere.
      myRouteGenerationRef.current += 1;
      cancelPendingRouteRequest('destination');
      lastRouteFetchRef.current = null;
      forceRouteRefetchRef.current = true;
      setMyRoute(null);
      setMyRouteDest(null);
      return;
    }
    if (!myLocation) return;
    const last = lastRouteFetchRef.current;
    const destChanged =
      !last || last.destLat !== myDestination.lat || last.destLng !== myDestination.lng;
    // While navigating, movement refetches stay paused (the locked
    // route + off-route reroute own it) — but a destination
    // set/change ALWAYS retargets, navigating or not (case #16).
    if (isNavigating && !destChanged && !forceRouteRefetchRef.current) return;
    if (
      forceRouteRefetchRef.current ||
      destChanged ||
      hasMovedMaterially(
        last ? { latitude: last.lat, longitude: last.lng } : null,
        myLocation,
        50
      )
    ) {
      fetchRouteNow();
    }
  }, [myLocation, myDestination, isNavigating, fetchRouteNow]);

  // ── Partner freshness: ONE truth (partnerLastFixAt + tick) ───────
  const isConnected =
    previewOverrides?.forceConnected ??
    (isGroupDrive
      ? rosterOthers.length > 0
      : partner?.isConnected ?? false);
  const activePartnerName = previewOverrides?.partnerName ?? partner?.displayName ?? 'Partner';
  // Preview (VisualReview) has no real partner fix: synthesise a
  // live one from the fixture distance/bearing so meet is reachable
  // in previews instead of permanently gated (L9).
  const partnerLastFixAt = previewOverrides?.forceConnected
    ? nowTick
    : selectedIsLegacyPartner
      ? appState.partnerLastFixAt
      : selectedRecord?.lastFixAt ?? null;
  const freshness = partnerFreshness(
    partnerLastFixAt,
    nowTick,
    selectedIsLegacyPartner ? partnerLocationSlice?.speedMps : selectedRecord?.speedMps
  );
  const partnerStale = freshness !== 'live';
  const partnerOffline = freshness === 'offline';
  const partnerNoFix = freshness === 'none';
  // Puck hides after 2 minutes without a fix — evaluated against the
  // ticking clock, not a memo keyed on values that stop changing
  // exactly when the partner dies (the old memo-dead hide, D3).
  const previewPartnerLocation =
    previewOverrides?.forceConnected && myLocation
      ? {
          latitude:
            myLocation.latitude +
            ((previewOverrides.distanceMeters ?? 1200) / 111_320) *
              Math.cos(((previewOverrides.bearingDegrees ?? 45) * Math.PI) / 180),
          longitude:
            myLocation.longitude +
            ((previewOverrides.distanceMeters ?? 1200) /
              (111_320 * Math.cos((myLocation.latitude * Math.PI) / 180))) *
              Math.sin(((previewOverrides.bearingDegrees ?? 45) * Math.PI) / 180),
        }
      : null;
  const partnerMapLocation =
    partner?.location && partnerPuckVisible(true, partnerLastFixAt, nowTick)
      ? partner.location
      : previewPartnerLocation;
  const partnerLastSeenLabel =
    partnerLastFixAt != null && nowTick - partnerLastFixAt > PARTNER_STALE_MS
      ? `last seen ${
          nowTick - partnerLastFixAt < 60_000
            ? `${Math.floor((nowTick - partnerLastFixAt) / 1000)}s ago`
            : `${Math.floor((nowTick - partnerLastFixAt) / 60_000)}m ago`
        }`
      : null;

  const effectiveDistance = previewOverrides?.distanceMeters ?? rawDistance;
  const effectiveElapsedSeconds = previewOverrides?.elapsedSeconds ?? 0;

  // Real facing direction (gyro/compass): arrow faces where the
  // phone faces standing/walking; GPS course takes over driving.
  // Subscribed only while the drive screen is visible.
  const deviceHeading = useDeviceHeading({
    enabled: appActive && (activeTab === 'drive' || isNavigating),
    gpsCourseDeg: myLocation?.heading,
    speedMps: myLocation?.speed,
  });

  // Partner-route fetching pauses when nobody can see it and it is
  // not guiding: background, music tab, destination modal (D13).
  // Fullscreen/minimised navigation keeps it live — it IS the
  // guidance there. Re-enable forces a catch-up fetch in the hook.
  const partnerFetchEnabled =
    !!previewOverrides ||
    (appActive &&
      !destModalOpen &&
      appState.session?.status === 'active' &&
      (activeTab === 'drive' || isNavigating));
  // Whose journey this is, fixed when the mode starts (or restored).
  const restoredTargetRef = useRef<string | null>(null);
  const journeyTargetRef = useRef<{
    id: string | null;
    name: string;
    seen: boolean;
    since: number;
  } | null>(null);
  const currentTargetId = partner?.id ?? null;
  if (partnerMapMode === 'none') {
    journeyTargetRef.current = null;
  } else {
    if (!journeyTargetRef.current) {
      journeyTargetRef.current = {
        id: restoredTargetRef.current,
        name: 'Your partner',
        seen: false,
        since: Date.now(),
      };
      restoredTargetRef.current = null;
    }
    const target = journeyTargetRef.current;
    target.id = target.id ?? currentTargetId;
    if (target.id !== null && target.id === currentTargetId) {
      target.seen = true;
      target.name = activePartnerName;
    }
  }
  const journeyTarget = journeyTargetRef.current;
  const journeyTargetStatus =
    journeyTarget && !previewOverrides
      ? journeyTargetState({
          targetId: journeyTarget.id,
          targetSeen: journeyTarget.seen,
          currentId: currentTargetId,
          rosterIds: rosterOthers.map((r) => r.userId),
          freshness,
          msInMode: Date.now() - journeyTarget.since,
        })
      : 'ok';
  // Never fetch a route to whoever the selection fell back to.
  const journeyOnTarget =
    journeyTargetStatus === 'ok' || journeyTargetStatus === 'offline';
  const meetFinalApproach = finalApproach({
    me: myLocation,
    partnerExact: journeyOnTarget ? partnerMapLocation : null,
    myHeadingDeg: deviceHeading.headingDeg,
    myAccuracyMeters: myLocation?.accuracy,
    partnerAccuracyMeters: selectedRecord?.accuracyM,
    partnerFixAgeMs:
      partnerLastFixAt != null ? Math.max(0, nowTick - partnerLastFixAt) : undefined,
  });
  const meet = usePartnerRoute({
    mode: 'meet',
    active: partnerMapMode === 'meet' && journeyOnTarget,
    enabled: partnerFetchEnabled,
    myLocation,
    partnerLocation: partnerMapLocation,
    partnerLastFixAt,
    partnerId: partner?.id ?? null,
    destination: myDestination,
    now: nowTick,
  });
  const theirs = usePartnerRoute({
    mode: 'theirs',
    active: partnerMapMode === 'theirs' && journeyOnTarget,
    enabled: partnerFetchEnabled,
    myLocation,
    partnerLocation: partnerMapLocation,
    partnerLastFixAt,
    partnerId: partner?.id ?? null,
    destination: myDestination,
    now: nowTick,
  });
  const showPartnerRoute = partnerMapMode === 'theirs';
  // View-only theirs (plan §5): one policy drives alternatives,
  // the Start button and route taps for every partner mode.
  const modeControls = partnerModeControls(partnerMapMode, isNavigating);
  const meetRetry = meet.retry;

  // Arrival/met latch (D8): sustained togetherness, with hysteresis.
  const arrivalLatchRef = useRef(createArrivalLatch());
  const [metPartner, setMetPartner] = useState(false);
  useEffect(() => {
    if (partnerMapMode !== 'meet') {
      arrivalLatchRef.current.reset();
      setMetPartner(false);
      return;
    }
    setMetPartner(arrivalLatchRef.current.push(effectiveDistance, nowTick));
  }, [partnerMapMode, effectiveDistance, nowTick]);

  useEffect(() => {
    // PR #42: meet mode gets the tightest broadcast cadence.
    locationService.setLocationCadenceContext({
      meeting: partnerMapMode === 'meet',
    });
  }, [partnerMapMode]);
  // PR #42: screen-off broadcasts sparsely (dead reckoning covers).
  useEffect(() => {
    locationService.setLocationCadenceContext({ screenOn: appActive });
  }, [appActive]);

  // ── The journey value ─────────────────────────────────────────────
  const journeyKind: 'direct' | 'meet' =
    partnerMapMode === 'meet' ? 'meet' : 'direct';
  const journeyRoute: RouteResult | null =
    journeyKind === 'meet'
      ? meet.tagCurrent
        ? meet.route
        : null
      : myRouteTagCurrent
        ? myRoute
        : null;
  const journeyOption =
    journeyKind === 'direct' && myRouteTagCurrent ? selectedRouteOption : null;
  const activeRouteGeometry = journeyOption?.geometry ?? journeyRoute?.geometry ?? null;
  const activeDistanceMeters =
    journeyOption?.distanceMeters ?? journeyRoute?.distanceMeters ?? 0;
  const activeSteps = journeyOption?.steps ?? journeyRoute?.steps ?? [];
  const activeDistanceKm = (activeDistanceMeters / 1000).toFixed(1);
  // Guidance is paused while the journey retargets (tag mismatch):
  // HUD/voice say "Updating route…" rather than guiding the old one.
  const journeyUpdating =
    journeyKind === 'meet'
      ? !meet.tagCurrent || meet.status === 'loading'
      : !!myDestination && !myRouteTagCurrent;
  // Detour vs the SELECTED direct route, not the primary (D16), and
  // only when both journeys describe the current destination.
  const meetDetourSeconds =
    myDestination && meet.route && meet.tagCurrent && myRouteTagCurrent
      ? Math.max(
          0,
          Math.round(
            meet.route.durationSeconds -
              (selectedRouteOption?.durationSeconds ?? myRoute?.durationSeconds ?? 0)
          )
        )
      : null;

  // Full-screen navigation hides the action bar; don't leave the
  // partner sheet open behind it.
  useEffect(() => {
    if (isNavigating && !navMinimized) setPartnerSheetOpen(false);
  }, [isNavigating, navMinimized]);

  // ── Turn-by-turn controls (consume the journey, D1) ───────────────
  // PR-4 shared tap guard for this screen's primary controls:
  // start-nav, meet/theirs flip, route proposal, proposal/nav-invite
  // decisions, destination change, drive transport.
  const tapGuard = useTapGuard();

  // Host code controls (group drives): lock/unlock joins, rotate
  // the code. Tap-guarded + single-flight in the service, so a
  // double-tap can never rotate twice and strand the group with a
  // code nobody saw. Success mirrors to the group by broadcast;
  // heartbeat/reconcile carry the same truth as backstop.
  const [codeActionBusy, setCodeActionBusy] = useState<
    'lock' | 'rotate' | null
  >(null);
  const handleToggleCodeLock = useCallback(async () => {
    const sessionId = appState.session?.id;
    if (!sessionId || codeActionBusy) return;
    if (!tapGuard.tryAcquire('code-lock', 700)) return;
    const nextLocked = !appState.session?.codeLocked;
    setCodeActionBusy('lock');
    try {
      const result = await setCodeLocked(sessionId, nextLocked);
      if (result.ok) {
        const locked = result.locked ?? nextLocked;
        dispatch({
          type: 'UPDATE_SESSION_LIFECYCLE',
          payload: { codeLocked: locked },
        });
        if (channel) {
          broadcastCodeLockChanged(channel, locked, appState.user?.id);
        }
        notify({
          id: `code-lock-${Date.now()}`,
          type: 'session',
          priority: 'normal',
          title: locked ? 'Joins locked' : 'Joins unlocked',
          message: locked
            ? 'No one else can join with the current code.'
            : 'Anyone with the code can join again.',
          duration: 3500,
        });
      } else {
        notify({
          id: `code-lock-failed-${Date.now()}`,
          type: 'session',
          priority: 'high',
          title: 'Could not update joins',
          message:
            result.code === 'NOT_HOST'
              ? 'Only the host can lock or unlock joins.'
              : 'Check your connection and try again.',
          duration: 4000,
        });
      }
    } finally {
      setCodeActionBusy(null);
    }
  }, [
    appState.session?.id,
    appState.session?.codeLocked,
    appState.user?.id,
    codeActionBusy,
    tapGuard,
    dispatch,
    channel,
    notify,
  ]);

  const handleRotateCode = useCallback(async () => {
    const sessionId = appState.session?.id;
    if (!sessionId || codeActionBusy) return;
    if (!tapGuard.tryAcquire('code-rotate', 700)) return;
    setCodeActionBusy('rotate');
    try {
      const result = await rotateSessionCode(sessionId);
      if (result.ok && result.codeValue) {
        dispatch({
          type: 'UPDATE_SESSION_LIFECYCLE',
          payload: { code: result.codeValue },
        });
        if (channel) {
          broadcastCodeRotated(channel, result.codeValue, appState.user?.id);
        }
        notify({
          id: `code-rotated-${Date.now()}`,
          type: 'session',
          priority: 'normal',
          title: 'New drive code',
          message: `Share ${result.codeValue} — the old code no longer works.`,
          duration: 5000,
        });
      } else {
        notify({
          id: `code-rotate-failed-${Date.now()}`,
          type: 'session',
          priority: 'high',
          title: 'Could not make a new code',
          message:
            result.code === 'NOT_HOST'
              ? 'Only the host can change the drive code.'
              : 'Check your connection and try again.',
          duration: 4000,
        });
      }
    } finally {
      setCodeActionBusy(null);
    }
  }, [
    appState.session?.id,
    appState.user?.id,
    codeActionBusy,
    tapGuard,
    dispatch,
    channel,
    notify,
  ]);

  // Everyone hears about my guidance, whoever is selected.
  const othersToTell = partner?.isConnected || rosterOthers.length > 0;
  // Extend / schedule the end. The prompt opens by itself near the
  // end, but never over full-screen guidance: there a short notice
  // says it, and the prompt waits until the map is minimised.
  const [extendOpen, setExtendOpen] = useState(false);
  const answeredEndRef = useRef<number | null>(null);
  const answeredStandInRef = useRef<number | null>(null);
  const noticedEndRef = useRef<string | null>(null);
  const hostName = rosterOthers.find((r) => r.role === 'host')?.displayName;
  const driveEnd = appState.session ? driveEndInfo(appState.session, nowTick) : null;
  // Host silent >10min: an online member may extend (server
  // re-checks). Recomputed on the freshness tick, so eligibility
  // appears as the silence crosses 10 minutes.
  const standInExtend =
    !isHost &&
    canStandInExtend({
      roster: appState.participants,
      userId: myUserId,
      nowMs: nowTick,
      endsAtMs: driveEnd?.endsAtMs ?? null,
      isSelf: true,
      selfOffline: appState.connectionQuality === 'offline',
    });
  const extendDue = shouldPromptExtend(driveEnd, answeredEndRef.current);
  const driveEndsAtMs = driveEnd?.endsAtMs ?? null;
  const guidanceFullScreen = isNavigating && !navMinimized;
  // The turn card is gone: banners go back to the top.
  useEffect(() => {
    if (!guidanceFullScreen) return;
    return () => setBannerTop(0);
  }, [guidanceFullScreen]);
  useEffect(() => {
    // A non-host may see the prompt before the host has been
    // silent 10 minutes (buttons disabled); when eligibility
    // arrives for the same end time, ask once more — now with a
    // working Extend button.
    const standInDue =
      standInExtend && answeredStandInRef.current !== driveEndsAtMs;
    if (
      (!extendDue && !standInDue) ||
      driveEndsAtMs === null ||
      !appActive ||
      previewOverrides
    ) {
      return;
    }
    if (guidanceFullScreen) {
      const noticeKey = `${driveEndsAtMs}:${standInExtend ? 'stand-in' : 'plain'}`;
      if (noticedEndRef.current === noticeKey) return;
      noticedEndRef.current = noticeKey;
      notify({
        id: `drive-ending-${driveEndsAtMs}`,
        type: 'session',
        priority: 'high',
        title: `Drive ends at ${clockLabel(driveEndsAtMs)}`,
        message:
          isHost || standInExtend
            ? 'When it is safe, minimise the map to extend it.'
            : `Only the host${hostName ? ` (${hostName})` : ''} can extend it.`,
        duration: 6000,
      });
      return;
    }
    if (endConfirmOpen) return;
    answeredEndRef.current = driveEndsAtMs;
    if (standInExtend) answeredStandInRef.current = driveEndsAtMs;
    setExtendOpen(true);
  }, [
    extendDue, driveEndsAtMs, appActive, previewOverrides,
    guidanceFullScreen, endConfirmOpen, isHost, standInExtend, hostName, notify,
  ]);

  const handleDriveDecision = useCallback(
    async (action: 'keep_6h' | 'end_1h' | 'end_2h' | 'end_now') => {
      if (action === 'end_now') {
        setExtendOpen(false);
        setEndConfirmOpen(true);
        return;
      }
      const sessionId = appState.session?.id;
      if (!sessionId || !tapGuard.tryAcquire('drive-decision', 700)) return;
      const result = await sendDriveDecision(sessionId, action);
      if (result.ok && result.lifecycle) {
        const { leaseExpiresAt, maxExpiresAt, scheduledEndAt, checkinId } = result.lifecycle;
        dispatch({ type: 'UPDATE_SESSION_LIFECYCLE', payload: result.lifecycle });
        if (channel) {
          broadcastSessionDecision(
            channel, action, leaseExpiresAt, maxExpiresAt, scheduledEndAt,
            checkinId, appState.user?.displayName || 'Driver', appState.user?.id
          );
        }
        setExtendOpen(false);
        const endsAt = Date.parse(leaseExpiresAt ?? '');
        notify({
          id: `drive-decision-${Date.now()}`,
          type: 'session',
          priority: 'normal',
          title: action === 'keep_6h' ? 'Drive extended' : 'Drive end set',
          message: Number.isFinite(endsAt)
            ? `This drive now ends at ${clockLabel(endsAt)}.`
            : 'Everyone in the drive has been told.',
          duration: 4000,
        });
        return;
      }
      notify({
        id: `drive-decision-failed-${Date.now()}`,
        type: 'session',
        priority: 'high',
        title: result.ended ? 'Drive already ended' : 'Drive time not changed',
        message: result.ended
          ? 'This drive is already over, so it could not be extended.'
          : result.code === 'NOT_HOST'
            ? 'Only the host can do that right now — they may have just come back. Try again in a moment.'
            : 'Check your connection and try again.',
        duration: 4000,
      });
      if (result.ended || result.code === 'NOT_HOST') setExtendOpen(false);
    },
    [appState.session?.id, appState.user?.displayName, appState.user?.id, tapGuard, dispatch, channel, notify]
  );

  const navStartGuardRef = useRef(false);
  const startNavigation = useCallback(() => {
    // View-only theirs: never start (mine or theirs) straight out
    // of the partner-route view — exit the view first, then start
    // deliberately. Also covers nav-invite accept while viewing.
    if (partnerMapMode === 'theirs') {
      const toast = theirsViewOnlyToast(activePartnerName);
      notify({
        id: `theirs-view-only-${Date.now()}`,
        type: 'route',
        priority: 'normal',
        title: toast.title,
        message: toast.message,
        duration: 3500,
      });
      return;
    }
    if (navStartGuardRef.current || isNavigating) return; // double-tap (L1)
    if (activeSteps.length === 0) return;
    if (!tapGuard.tryAcquire('start-navigation', 800)) return;
    navStartGuardRef.current = true;
    LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
    navSpokenRef.current = { far: -1, near: -1 };
    setNavOffRoute(false);
    offRouteSamplesRef.current = 0;
    navArrivedRef.current = false;
    setNavArrived(false);
    setNavProgress(null);
    setIsNavigating(true);
    setNavMinimized(false);
    locationService.setNavigationMode(true);
    if (navVoiceEnabled) {
      // How to set off. The first turn is announced on approach.
      const firstRealStep = activeSteps[0];
      if (firstRealStep?.maneuver?.instruction) {
        speakGuidance(firstRealStep.maneuver.instruction);
      }
    }
    if (channel && othersToTell && appState.user) {
      broadcastNavigationStarted(channel, appState.user.displayName || 'Driver', appState.user.id);
    }
  }, [activeSteps, isNavigating, navVoiceEnabled, channel, othersToTell, appState.user, partnerMapMode, activePartnerName, notify, tapGuard]);

  const stopNavigation = useCallback(
    (reason: 'stopped' | 'arrived' = 'stopped') => {
      // Second tap before the button is gone: already announced.
      if (!navStartGuardRef.current) return;
      LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
      stopGuidance();
      setNavOffRoute(false);
      locationService.setNavigationMode(false);
      navStartGuardRef.current = false;
      setIsNavigating(false);
      setNavMinimized(false);
      forceRouteRefetchRef.current = true;
      // An arrival was already announced; closing adds nothing.
      if (navArrivedRef.current) return;
      if (channel && othersToTell && appState.user) {
        broadcastNavigationStopped(channel, appState.user.displayName || 'Driver', appState.user.id);
        broadcastNavigationEnded(
          channel,
          reason,
          appState.user.displayName || 'Driver',
          appState.user.id,
          myDestination?.name,
          journeyKind === 'meet' && !myDestination ? 'meet' : undefined
        );
      }
    },
    [channel, othersToTell, appState.user, myDestination, journeyKind]
  );

  const handleAcceptNavInvite = useCallback(() => {
    const invite = appState.navInvite;
    if (!invite) return;
    // PR-4 latch: accept+decline double-tap (or a stale second tap
    // before the modal unmounts) decides exactly once.
    if (!tapGuard.tryAcquire(`nav-invite:${invite.at}`)) return;
    dispatch({ type: 'SET_NAV_INVITE', payload: null });
    if (!isNavigating && activeSteps.length > 0) {
      startNavigation();
    }
  }, [appState.navInvite, tapGuard, dispatch, isNavigating, activeSteps.length, startNavigation]);

  const handleDeclineNavInvite = useCallback(() => {
    const invite = appState.navInvite;
    if (invite && !tapGuard.tryAcquire(`nav-invite:${invite.at}`)) return;
    dispatch({ type: 'SET_NAV_INVITE', payload: null });
  }, [appState.navInvite, tapGuard, dispatch]);

  // Destination set/change/clear from ANY source (me, partner,
  // reconcile) flows through this one consequence handler (D4):
  // theirs never resurrects after a clear, meet retargets, direct
  // navigation stops on clear exactly like a local clear.
  const prevDestinationRef = useRef(myDestination);
  const destinationSeenRef = useRef(false);
  useEffect(() => {
    const prev = prevDestinationRef.current;
    prevDestinationRef.current = myDestination;
    if (!destinationSeenRef.current) {
      destinationSeenRef.current = true;
      return;
    }
    const changed =
      (prev?.lat ?? null) !== (myDestination?.lat ?? null) ||
      (prev?.lng ?? null) !== (myDestination?.lng ?? null);
    if (!changed) return;
    if (!myDestination && partnerMapMode === 'theirs') {
      setPartnerMapMode('none');
    }
    const consequence = navAfterDestinationChange({
      isNavigating,
      mode: partnerMapMode,
      nextDestination: myDestination,
    });
    if (consequence === 'stop') {
      stopNavigation();
    } else if (consequence === 'retarget') {
      navSpokenRef.current = { far: -1, near: -1 };
      setNavOffRoute(false);
      offRouteSamplesRef.current = 0;
      navArrivedRef.current = false;
      setNavArrived(false);
      setNavProgress(null);
      if (navVoiceEnabled) {
        speakGuidance(
          myDestination
            ? 'Destination updated. Rerouting.'
            : partnerMapMode === 'meet'
              ? `Destination cleared. Guiding you to ${activePartnerName}.`
              : 'Destination cleared.'
        );
      }
    }
  }, [myDestination, isNavigating, partnerMapMode, stopNavigation, navVoiceEnabled, activePartnerName]);

  // Reset step tracking whenever the journey identity changes.
  useEffect(() => {
    navSpokenRef.current = { far: -1, near: -1 };
    setNavOffRoute(false);
    offRouteSamplesRef.current = 0;
    rerouteSpokenRef.current = false;
    setNavProgress(null);
  }, [selectedRouteId, journeyKind, myDestination?.lat, myDestination?.lng]);

  // Progress along the route is only comparable on the same geometry:
  // a new or refetched line starts from its beginning (my position).
  const navGeometry = activeRouteGeometry ?? journeyRoute?.geometry;
  const navAlongGeometryRef = useRef(navGeometry);
  if (navAlongGeometryRef.current !== navGeometry) {
    navAlongGeometryRef.current = navGeometry;
    navAlongRef.current = 0;
  }

  // Live navigation progress over the JOURNEY route: step
  // advancement, voice, arrival (destination or met-latch) and
  // off-route rerouting of the same journey.
  useEffect(() => {
    if (!isNavigating || navArrivedRef.current) return;
    if (!myLocation || !journeyRoute || journeyUpdating) return;
    const steps = activeSteps;
    if (!steps || steps.length === 0) return;

    const progress = getRouteProgress(
      myLocation,
      activeRouteGeometry ?? journeyRoute.geometry,
      activeDistanceMeters || journeyRoute.distanceMeters,
      journeyOption?.durationSeconds ?? journeyRoute.durationSeconds,
      steps,
      navAlongRef.current
    );
    navAlongRef.current = progress.alongMeters;
    setNavProgress(progress);

    const arrive = (spoken: string) => {
      navArrivedRef.current = true;
      setNavArrived(true);
      locationService.setNavigationMode(false);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      if (navVoiceEnabled) {
        speakGuidance(spoken);
      }
      if (channel && appState.user) {
        broadcastNavigationEnded(
          channel,
          'arrived',
          appState.user.displayName || 'Driver',
          appState.user.id,
          myDestination?.name,
          journeyKind === 'meet' && !myDestination ? 'meet' : undefined
        );
      }
    };

    if (journeyKind === 'meet' && !myDestination) {
      // Partner is the destination: arrival is the met latch, not a
      // frozen route remainder — a moving target can't be "arrived"
      // by driving to where they were (D8).
      if (metPartner) {
        arrive(`You have met ${activePartnerName}`);
        return;
      }
    } else if (myDestination) {
      const straightLineToDest = getDistanceMeters(myLocation, {
        latitude: myDestination.lat,
        longitude: myDestination.lng,
      });
      if (
        hasArrived({
          remainingMeters: progress.remainingDistanceMeters,
          crossTrackMeters: progress.crossTrackMeters,
          straightLineMeters: straightLineToDest,
          accuracyMeters: myLocation.accuracy,
        })
      ) {
        arrive(`You have arrived at ${myDestination.name || 'your destination'}`);
        return;
      }
    }

    const stepIdx = progress.currentStepIndex;
    const offRoute = progress.crossTrackMeters > OFF_ROUTE_M;
    // A coarse fix beside the road is not a detour: keep announcing.
    const surelyOff = nextOffRouteSamples(0, progress.crossTrackMeters, myLocation.accuracy) > 0;
    const prompt =
      navVoiceEnabled && !surelyOff
        ? nextPrompt({
            step: steps[stepIdx],
            stepIndex: stepIdx,
            isLast: stepIdx === steps.length - 1,
            distanceMeters: progress.distanceToNextManeuverMeters,
            speedMps: myLocation.speed,
            spoken: navSpokenRef.current,
            destinationName: myDestination?.name,
            partnerName: activePartnerName,
            hasDestination: !!myDestination,
          })
        : null;
    if (prompt) {
      // Said at the turn: the early prompt for it is no longer due.
      navSpokenRef.current = {
        far: stepIdx,
        near: prompt.stage === 'near' ? stepIdx : navSpokenRef.current.near,
      };
      speakGuidance(prompt.text);
    }

    offRouteSamplesRef.current = nextOffRouteSamples(
      offRouteSamplesRef.current,
      progress.crossTrackMeters,
      myLocation.accuracy
    );
    if (!offRoute) {
      rerouteSpokenRef.current = false;
      setNavOffRoute(false);
    }
    if (offRouteSamplesRef.current >= 3 && Date.now() - rerouteCooldownRef.current > 10000) {
      rerouteCooldownRef.current = Date.now();
      offRouteSamplesRef.current = 0;
      navSpokenRef.current = { far: -1, near: -1 };
      setNavOffRoute(true);
      // Said once per detour: with no network the retry repeats every
      // 10s, and so did the announcement.
      if (navVoiceEnabled && !rerouteSpokenRef.current) {
        rerouteSpokenRef.current = true;
        speakGuidance('Rerouting');
      }
      if (journeyKind === 'meet') {
        meetRetry();
      } else {
        forceRouteRefetchRef.current = true;
        fetchRouteNow(true);
      }
    }
  }, [
    isNavigating, myLocation, journeyRoute, journeyUpdating, journeyKind,
    journeyOption, activeSteps, activeRouteGeometry, activeDistanceMeters,
    myDestination, metPartner, activePartnerName, navVoiceEnabled,
    fetchRouteNow, meetRetry, channel, appState.user,
  ]);

  const navStepIndex = navProgress?.currentStepIndex ?? 0;
  const navDistanceToNext = navProgress?.distanceToNextManeuverMeters;
  const navView = guidanceView({
    steps: activeSteps,
    stepIndex: navStepIndex,
    distanceToNextMeters: navDistanceToNext,
    arrived: navArrived,
    updating: journeyUpdating,
    offRoute: navOffRoute,
    gpsLost: !!myLocation?.updatedAtMs && nowTick - myLocation.updatedAtMs > GPS_LOST_MS,
    destinationName: myDestination?.name,
    partnerName: activePartnerName,
    hasDestination: !!myDestination,
  });
  const navLine = isNavigating
    ? navNotificationLine({
        title: navView.title,
        distanceMeters: navView.distance ? navDistanceToNext : null,
      })
    : null;
  useEffect(() => {
    void setDriveNavigationLine(navLine);
  }, [navLine]);
  useEffect(() => () => void setDriveNavigationLine(null), []);

  // ── Partner entry points (guarded, toggle-off, D7/case #38) ───────
  const exitPartnerMode = useCallback(() => {
    const consequence = navAfterModeExit({
      isNavigating,
      exitingMode: partnerMapMode,
      hasDestination: !!myDestination,
    });
    setPartnerMapMode('none');
    setPartnerSheetOpen(false);
    if (consequence === 'stop') {
      stopNavigation();
    } else if (consequence === 'retarget') {
      navSpokenRef.current = { far: -1, near: -1 };
      setNavProgress(null);
      forceRouteRefetchRef.current = true;
    }
  }, [isNavigating, partnerMapMode, myDestination, stopNavigation]);

  // Driver offline (>2 min) or gone from the drive: end the journey
  // honestly instead of routing to a ghost (D3) or to someone else.
  // Through exitPartnerMode, so guidance retargets or stops with it.
  useEffect(() => {
    const target = journeyTargetRef.current;
    if (!target || partnerMapMode === 'none') return;
    if (journeyTargetStatus === 'reselect') {
      dispatch({ type: 'SELECT_PARTICIPANT', payload: target.id });
      return;
    }
    if (journeyTargetStatus !== 'left' && journeyTargetStatus !== 'offline') return;
    const left = journeyTargetStatus === 'left';
    const ended = partnerMapMode === 'meet' ? 'Meet mode ended' : 'Their route is closed';
    notify({
      id: `partner-offline-${Date.now()}`,
      type: 'route',
      priority: 'normal',
      title: left ? `${target.name} left the drive` : `${target.name} went offline`,
      message: left ? `${ended}.` : `${ended} — their location stopped updating.`,
      duration: 5000,
    });
    exitPartnerMode();
  }, [partnerMapMode, journeyTargetStatus, exitPartnerMode, notify, dispatch]);

  const handlePartnerPress = useCallback(() => {
    if (!partnerMapLocation) {
      notify({
        id: `partner-noloc-${Date.now()}`,
        type: 'route',
        priority: 'normal',
        title: 'No Partner Location Yet',
        message: `Waiting for ${activePartnerName}'s first location fix before showing route options.`,
        duration: 4000,
      });
      return;
    }
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    // Open-only (L1): a double-tap used to toggle the sheet shut and
    // read as broken. The sheet has its own close affordances.
    setPartnerSheetOpen(true);
  }, [partnerMapLocation, activePartnerName, notify]);

  // The status chip is about this driver, so it opens this driver.
  // Opens without a location too: the sheet says why.
  const openPartnerFromChip = useCallback(() => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    setActiveTab('drive');
    setPartnerSheetOpen(true);
  }, []);

  // Group drives: tapping a chip/row/puck selects that member; the
  // partner card, meet-one and their-route retarget to them. A
  // selection change mid-journey exits the journey first — the
  // route on screen must never silently change whose it is.
  const handleSelectParticipant = useCallback(
    (participantId: string) => {
      if (participantId === selectedRecord?.userId) return;
      if (partnerMapMode !== 'none') exitPartnerMode();
      dispatch({ type: 'SELECT_PARTICIPANT', payload: participantId });
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    },
    [selectedRecord?.userId, partnerMapMode, exitPartnerMode, dispatch]
  );

  const handlePuckPress = useCallback(
    (participantId: string) => {
      const record = rosterOthers.find((r) => r.userId === participantId);
      if (!record) return;
      handleSelectParticipant(participantId);
      if (!record.location) {
        notify({
          id: `member-noloc-${Date.now()}`,
          type: 'route',
          priority: 'normal',
          title: 'No Location Yet',
          message: `Waiting for ${record.displayName}'s first location fix before showing route options.`,
          duration: 4000,
        });
        return;
      }
      setPartnerSheetOpen(true);
    },
    [rosterOthers, handleSelectParticipant, notify]
  );

  const handleShowPartnerRoute = useCallback(() => {
    if (!tapGuard.tryAcquire('partner-mode', 700)) return;
    if (partnerMapMode === 'theirs') {
      exitPartnerMode();
      return;
    }
    if (!myDestination) {
      notify({
        id: `partner-route-nodest-${Date.now()}`,
        type: 'route',
        priority: 'normal',
        title: 'No Destination Yet',
        message: `Set a destination first to see ${activePartnerName}'s route to it.`,
        duration: 4000,
      });
      return;
    }
    if (freshness === 'offline' && (partner?.location || previewPartnerLocation)) {
      notify({
        id: `partner-route-offline-${Date.now()}`,
        type: 'route',
        priority: 'normal',
        title: `${activePartnerName} Has Gone Quiet`,
        message: 'Their location stopped updating — waiting for a fresh fix.',
        duration: 4000,
      });
      return;
    }
    if (!partnerMapLocation || freshness === 'offline' || freshness === 'none') {
      notify({
        id: `partner-route-noloc-${Date.now()}`,
        type: 'route',
        priority: 'normal',
        title: 'No Partner Location Yet',
        message: `Waiting for ${activePartnerName}'s location before showing their route.`,
        duration: 4000,
      });
      return;
    }
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    setPartnerSheetOpen(false);
    setPartnerMapMode('theirs');
  }, [tapGuard, partnerMapMode, exitPartnerMode, myDestination, partnerMapLocation, freshness, activePartnerName, notify]);

  const handleShowMeetRoute = useCallback(() => {
    if (!tapGuard.tryAcquire('partner-mode', 700)) return;
    if (partnerMapMode === 'meet') {
      exitPartnerMode();
      return;
    }
    const block = meetEntryBlock({
      partnerLocation: partner?.location ?? previewPartnerLocation,
      myLocation,
      partnerLastFixAt,
      now: Date.now(),
    });
    if (block) {
      const copy =
        block === 'no-my-fix'
          ? {
              title: 'Waiting For Your GPS',
              message: locationDenied
                ? 'Location permission is off — allow it to navigate to your partner.'
                : 'Still acquiring your location. Meet mode needs your fix first.',
            }
          : block === 'partner-stale'
            ? {
                title: `${activePartnerName} Has Gone Quiet`,
                message: `Their last fix is over a minute old, so there is no live position to meet.`,
              }
            : {
                title: 'No Partner Location Yet',
                message: `Waiting for ${activePartnerName}'s location before navigating to them.`,
              };
      notify({
        id: `meet-blocked-${Date.now()}`,
        type: 'route',
        priority: 'normal',
        title: copy.title,
        message: copy.message,
        duration: 4000,
      });
      return;
    }
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    setPartnerSheetOpen(false);
    setPartnerMapMode('meet');
  }, [
    tapGuard, partnerMapMode, exitPartnerMode, partnerMapLocation, myLocation,
    partnerLastFixAt, locationDenied, activePartnerName, notify,
  ]);

  const meetAvailable =
    meetEntryBlock({
      partnerLocation: partnerMapLocation,
      myLocation,
      partnerLastFixAt,
      now: nowTick,
    }) === null;
  const theirsAvailable =
    !!myDestination && !!partnerMapLocation &&
    freshness !== 'offline' && freshness !== 'none';

  // Group pucks for DriveMap (offline members hide, chips remain).
  // Identity changes only when the roster/fixes/tick change.
  const groupPucks: PuckData[] | undefined = useMemo(() => {
    if (!isGroupDrive) return undefined;
    return rosterOthers
      .filter((record) => rosterPuckVisible(record, nowTick))
      .map((record) => ({
        id: record.userId,
        name: record.displayName,
        color: participantColor(record, {
          isLegacyPartner: record.userId === partnerSlice?.id,
          isDark,
        }),
        latitude: record.location!.latitude,
        longitude: record.location!.longitude,
        stale: participantFreshness(record, nowTick) !== 'live',
        speedMps: record.speedMps,
        headingDeg: record.headingDeg,
        fixAtMs: record.lastFixAt,
        isMeetStop:
          partnerMapMode === 'meet' &&
          record.userId === selectedRecord?.userId &&
          !!myDestination,
        selected: record.userId === selectedRecord?.userId,
      }));
  }, [
    isGroupDrive,
    rosterOthers,
    nowTick,
    partnerSlice?.id,
    isDark,
    partnerMapMode,
    selectedRecord?.userId,
    myDestination,
  ]);

  // Android back unwinds layers before the end-drive confirm (D9):
  // partner sheet → meet/theirs → minimise nav → music tab → end confirm.
  useEffect(() => {
    if (previewOverrides) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      const action = resolveBackAction({
        endConfirmOpen,
        panelOpen: partnerSheetOpen,
        mode: partnerMapMode,
        isNavigating,
        navMinimized,
        activeTab,
      });
      switch (action) {
        case 'close-end-confirm':
          if (!endingRef.current) setEndConfirmOpen(false);
          return true;
        case 'close-panel':
          setPartnerSheetOpen(false);
          return true;
        case 'exit-partner-mode':
          exitPartnerMode();
          return true;
        case 'minimise-nav':
          LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
          setNavMinimized(true);
          return true;
        case 'drive-tab':
          setActiveTab('drive');
          return true;
        default:
          setEndConfirmOpen(true);
          return true;
      }
    });
    return () => sub.remove();
  }, [
    previewOverrides, endConfirmOpen, partnerSheetOpen, partnerMapMode,
    isNavigating, navMinimized, activeTab, exitPartnerMode,
  ]);

  // Persist journey intent for process-death resume (D14); restore
  // once when the session is known, with a fresh fetch (routes are
  // never persisted). Restored navigation waits for its route —
  // guidance stays paused until the journey tag is current.
  const sessionId = appState.session?.id ?? null;
  const intentRestoredRef = useRef(false);
  const [intentLoaded, setIntentLoaded] = useState(false);
  useEffect(() => {
    if (!sessionId || intentRestoredRef.current || previewOverrides) return;
    intentRestoredRef.current = true;
    void getJourneyIntent(sessionId).then((intent) => {
      setIntentLoaded(true);
      if (!intent) return;
      // Their-route without a destination must not resurrect.
      const mode =
        intent.mode === 'theirs' && !routeFetchInputsRef.current.myDestination
          ? 'none'
          : intent.mode;
      if (intent.targetParticipantId) {
        dispatch({
          type: 'SELECT_PARTICIPANT',
          payload: intent.targetParticipantId,
        });
      }
      if (mode !== 'none') {
        restoredTargetRef.current = intent.targetParticipantId ?? null;
        setPartnerMapMode(mode);
      }
      if (intent.isNavigating) {
        navStartGuardRef.current = true;
        setIsNavigating(true);
        setNavMinimized(intent.navMinimized);
        locationService.setNavigationMode(true);
      }
    });
  }, [sessionId, previewOverrides, dispatch]);
  useEffect(() => {
    if (!sessionId || previewOverrides || !intentLoaded) return;
    void saveJourneyIntent({
      version: 2,
      sessionId,
      mode: partnerMapMode,
      isNavigating,
      navMinimized,
      savedAt: Date.now(),
      // The journey's own driver, not who the selection fell back to.
      targetParticipantId:
        journeyTargetRef.current?.id ?? selectedRecord?.userId ?? null,
    });
  }, [
    sessionId,
    previewOverrides,
    intentLoaded,
    partnerMapMode,
    isNavigating,
    navMinimized,
    selectedRecord?.userId,
  ]);

  // ── Map style (layers button cycles; pick persists) ──────────────
  const { activeMapStyle, activeMapStyleUrl, selectMapStyle, cycleMapStyle } = useMapStyle(isDark);

  const handleSelectRoute = useCallback((route: RouteOption) => {
    // Alternative selection is direct-journey UI (D16): while a
    // partner overlay is active it must not silently change the
    // blue line or broadcast a proposal mid-meet. In theirs view
    // the tap is inert but explained (view-only, plan §5).
    if (partnerMapMode === 'theirs') {
      const toast = theirsViewOnlyToast(activePartnerName);
      notify({
        id: `theirs-route-tap-${Date.now()}`,
        type: 'route',
        priority: 'normal',
        title: toast.title,
        message: toast.message,
        duration: 3500,
      });
      return;
    }
    if (partnerMapMode !== 'none') return;
    // PR-4: re-tapping the selected route (badge or line) is a
    // no-op, and a burst of alternative taps broadcasts ONE
    // proposal — the first — instead of a proposal per tap.
    if (route.id === selectedRouteOption?.id) return;
    if (!tapGuard.tryAcquire('route-proposal', 800)) return;
    const previousIdentity = selectedRouteOption
      ? routeIdentityForOption(selectedRouteOption, myDestination?.name)
      : lastSelectedIdentityRef.current;
    const identity = routeIdentityForOption(route, myDestination?.name);
    setSelectedRouteId(route.id);
    lastSelectedIdentityRef.current = identity;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});

    // Suggest it to the group: I have already switched MY route;
    // each other driver decides for their own car only.
    if (channel && (partner?.isConnected || rosterOthers.length > 0)) {
      const primaryRoute = myRoute?.alternatives?.find((r) => r.isPrimary) || myRoute?.alternatives?.[0];
      const deltaSec = primaryRoute ? route.durationSeconds - primaryRoute.durationSeconds : 0;
      const deltaMeters = primaryRoute ? route.distanceMeters - primaryRoute.distanceMeters : 0;

      const proposalId = newEventId('prop');
      // Record the outgoing suggestion BEFORE broadcasting, with
      // the eligible-voter snapshot (everyone else right now) so
      // votes tally as "X of Y accepted". Votes never reroute or
      // revert me — I keep the route I just chose either way.
      dispatch({
        type: 'SET_OUTGOING_ROUTE_PROPOSAL',
        payload: {
          proposalId,
          identity,
          previousIdentity,
          eligibleVoterIds: rosterOthers.map((r) => r.userId),
          votes: {},
          summary: route.summary || route.title || 'Alternative Route',
          expiresAtMs: Date.now() + PROPOSAL_WINDOW_MS,
        },
      });
      broadcastRouteProposal(
        channel,
        {
          proposalId,
          proposerUserId: appState.user?.id,
          proposerName: appState.user?.displayName || 'Driver',
          destinationName: myDestination?.name || 'Destination',
          destinationVersion: destinationServerVersion ?? undefined,
          routeId: route.id,
          routeTitle: route.title,
          // Summary + corridor roads identify the corridor on the
          // partner's phone; the rank title ("Alt 1") does not —
          // sending it AS the summary was why "Keep New Route"
          // matched nothing (or the route already selected).
          alternativeRouteSummary: route.summary || route.title || 'Alternative Route',
          corridorRoads: identity.corridorRoads,
          distanceMeters: route.distanceMeters,
          durationSeconds: route.durationSeconds,
          deltaDistanceMeters: deltaMeters,
          deltaDurationSeconds: deltaSec,
        },
        appState.session?.id
      );

      notify({
        id: `prop-sent-${proposalId}`,
        type: 'route',
        priority: 'low',
        title: 'Route Selected',
        message:
          rosterOthers.length > 1
            ? `Switched your route to ${route.summary || route.title}. Suggested to ${rosterOthers.length} drivers — each decides for themselves.`
            : `Switched your route to ${route.summary || route.title}. Suggested to ${partner?.displayName || 'your partner'}.`,
        duration: 3000,
      });
    }
  }, [tapGuard, selectedRouteOption, partnerMapMode, activePartnerName, channel, partner?.isConnected, partner?.displayName, rosterOthers, myRoute?.alternatives, appState.user, myDestination?.name, destinationServerVersion, appState.session?.id, notify, dispatch]);

  // Tapping the partner's dashed line in theirs view: inert, with
  // the view-only explanation — never a switch onto their route.
  const handlePartnerRoutePress = useCallback(() => {
    if (partnerMapMode !== 'theirs') return;
    const toast = theirsViewOnlyToast(activePartnerName);
    notify({
      id: `theirs-line-tap-${Date.now()}`,
      type: 'route',
      priority: 'normal',
      title: toast.title,
      message: toast.message,
      duration: 3500,
    });
  }, [partnerMapMode, activePartnerName, notify]);

  const handleAcceptRouteProposal = useCallback(async () => {
    const proposal = appState.routeProposal;
    if (!proposal) return;
    // PR-4 latch: accept+decline race decides once, one decision
    // broadcast, even if both taps land before the modal unmounts.
    if (!tapGuard.tryAcquire(`route-decision:${proposal.id}`)) return;

    // Dismiss the popup IMMEDIATELY. It previously stayed on screen until
    // the backend answered the decision POST — on a cold backend that read
    // as a frozen app. The decision broadcast is fire-and-forget now.
    dispatch({ type: 'SET_ROUTE_PROPOSAL', payload: null });

    const decide = (decision: 'accepted' | 'rejected') => {
      if (channel) {
        void broadcastRouteDecision(
          channel,
          proposal.id,
          decision,
          appState.user?.displayName || 'Partner',
          appState.user?.id || '',
          appState.session?.id,
          proposal.alternativeRouteSummary
        );
      }
    };

    // Too late (2 min), or the destination changed since it was made:
    // applying it would switch corridors for the wrong trip. A late
    // tap casts no vote; the server closed the poll as well.
    const expired = isProposalExpired(proposal, Date.now());
    if (
      expired ||
      isProposalObsolete(
        proposal,
        myDestination
          ? { name: myDestination.name, serverVersion: destinationServerVersion }
          : null
      )
    ) {
      if (!expired) decide('rejected');
      notify({
        id: `route-stale-${Date.now()}`,
        type: 'route',
        priority: 'normal',
        title: 'Route Proposal Expired',
        message: expired
          ? 'That suggestion is no longer open, so nothing was switched.'
          : 'The destination changed since that route was proposed, so nothing was switched.',
        duration: 5000,
      });
      return;
    }

    // Match the proposed CORRIDOR against our alternatives by major
    // road names (routeProposalMatch). The proposer's fingerprint
    // id and rank title ("Alt 1") do not identify a corridor on
    // this device — matching on them was the "Keep New, stayed
    // old" bug.
    const identity: RouteIdentity = {
      routeId: proposal.routeId,
      routeTitle: proposal.routeTitle,
      summary: proposal.alternativeRouteSummary,
      corridorRoads: proposal.corridorRoads,
      deltaDistanceMeters:
        proposal.deltaDistanceMeters ?? proposal.routeSummary?.deltaDistanceMeters,
      deltaDurationSeconds:
        proposal.deltaDurationSeconds ?? proposal.routeSummary?.deltaDurationSeconds,
      destinationName: proposal.destinationName,
    };
    let matchingRoute = matchProposedRoute(myRoute?.alternatives, identity);
    if (!matchingRoute) {
      // Alternatives may be missing/stale on this device (not yet
      // fetched, filtered candidate set). One fresh fetch on this
      // tap — never steady-state — then match again before
      // honestly declining.
      const fresh = await fetchRouteNow();
      matchingRoute = matchProposedRoute(fresh?.alternatives, identity);
    }

    if (matchingRoute) {
      // The one selection every surface derives from: map line,
      // ETA/distance, navigation steps and meet detour.
      setSelectedRouteId(matchingRoute.id);
      lastSelectedIdentityRef.current = routeIdentityForOption(
        matchingRoute,
        myDestination?.name
      );
      dispatch({
        type: 'SET_ACCEPTED_ALTERNATIVE_ROUTE',
        payload: {
          proposalId: proposal.id,
          summary: matchingRoute.summary || proposal.alternativeRouteSummary || 'Alternative Route',
        },
      });
      decide('accepted');
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    } else {
      // Could not identify that corridor on this device. Keep our
      // own route and tell the proposer honestly (a decline vote;
      // their route is untouched either way).
      decide('rejected');
      notify({
        id: `route-match-fail-${Date.now()}`,
        type: 'route',
        priority: 'normal',
        title: 'Route Not Matched',
        message: "That route isn't among your options, so you're staying on your current route.",
        duration: 5000,
      });
    }
  }, [tapGuard, appState.routeProposal, appState.user, appState.session?.id, channel, dispatch, myRoute?.alternatives, myDestination, destinationServerVersion, fetchRouteNow, notify]);

  const handleRejectRouteProposal = useCallback(async () => {
    const proposal = appState.routeProposal;
    if (!proposal) return;
    if (!tapGuard.tryAcquire(`route-decision:${proposal.id}`)) return;

    // Dismiss first (see handleAcceptRouteProposal) — never wait on network.
    // Local decide: declining keeps MY route and records a decline
    // vote in the proposer's tally. Nobody else's route changes.
    dispatch({ type: 'SET_ROUTE_PROPOSAL', payload: null });

    if (channel && !isProposalExpired(proposal, Date.now())) {
      void broadcastRouteDecision(
        channel,
        proposal.id,
        'rejected',
        appState.user?.displayName || 'Partner',
        appState.user?.id || '',
        appState.session?.id,
        proposal.alternativeRouteSummary
      );
    }

    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
  }, [tapGuard, appState.routeProposal, appState.user, appState.session?.id, channel, dispatch]);

  // Dismiss the banner without voting (tally stays pending).
  const handleDismissRouteProposal = useCallback(() => {
    dispatch({ type: 'SET_ROUTE_PROPOSAL', payload: null });
  }, [dispatch]);

  // The banner closes itself when the suggestion window ends.
  const proposalExpiresAtMs = appState.routeProposal?.expiresAtMs;
  useEffect(() => {
    if (typeof proposalExpiresAtMs !== 'number') return;
    const timer = setTimeout(
      () => dispatch({ type: 'EXPIRE_ROUTE_PROPOSALS', payload: { nowMs: Date.now() } }),
      Math.max(0, proposalExpiresAtMs - Date.now())
    );
    return () => clearTimeout(timer);
  }, [proposalExpiresAtMs, dispatch]);

  // Outgoing tally expires with the suggestion window (2 min,
  // matching the backend proposal expiry).
  const outgoingProposal = appState.outgoingRouteProposal;
  useEffect(() => {
    if (!outgoingProposal) return;
    const remaining = outgoingProposal.expiresAtMs - Date.now();
    if (remaining <= 0) {
      dispatch({ type: 'SET_OUTGOING_ROUTE_PROPOSAL', payload: null });
      return;
    }
    const timer = setTimeout(() => {
      dispatch({ type: 'SET_OUTGOING_ROUTE_PROPOSAL', payload: null });
    }, remaining);
    return () => clearTimeout(timer);
  }, [outgoingProposal?.proposalId, outgoingProposal?.expiresAtMs, dispatch]);
  const outgoingTally = outgoingProposal
    ? proposalTally(outgoingProposal.votes, outgoingProposal.eligibleVoterIds)
    : null;

  // Shared destination: anyone may set/change/clear. Attribution
  // is recorded locally and enforced server-side; after someone
  // ELSE's change a short cooldown stops flap wars (my own fix
  // is always instant). Shown at once, but only a change the
  // server saved is broadcast; anything else is undone
  // (services/destinationSave.ts).
  const handleDestinationChange = useCallback(
    async (dest: { name: string; lat: number; lng: number } | null) => {
      const remainingMs = destinationCooldownRemainingMs({
        lastChange: appState.destinationLastChange,
        myUserId: appState.user?.id,
        nowMs: Date.now(),
      });
      if (remainingMs > 0) {
        const changer =
          appState.destinationLastChange?.displayName || 'Another driver';
        notify({
          id: `dest-cooldown-${Date.now()}`,
          type: 'destination',
          priority: 'normal',
          title: 'Destination just changed',
          message: `${changer} just changed the shared destination. You can change it in ${Math.ceil(remainingMs / 1000)}s.`,
          duration: 4000,
        });
        return;
      }
      if (!tapGuard.tryAcquire('destination-change')) return;
      const changeId = newEventId('dest-change');
      const me = appState.user;
      const lastChange = me
        ? {
            userId: me.id,
            displayName: me.displayName,
            atMs: Date.now(),
            kind: dest ? ('set' as const) : ('cleared' as const),
          }
        : null;
      const senderName = me?.displayName || 'Driver';
      try {
        setDestModalOpen(false);
        await changeDestination({
          fetcher: authFetch,
          sessionId: appState.session?.id,
          destination: dest,
          changeId,
          apply: () =>
            dispatch({
              type: 'SET_MY_DESTINATION',
              payload: { destination: dest, lastChange, changeId },
            }),
          confirm: (serverVersion) =>
            dispatch({
              type: 'CONFIRM_DESTINATION',
              payload: { changeId, destination: dest, serverVersion, lastChange },
            }),
          rollback: () => dispatch({ type: 'ROLLBACK_DESTINATION', payload: { changeId } }),
          broadcast: (serverVersion) => {
            if (!channel) return;
            if (dest) {
              broadcastDestinationSet(channel, dest, senderName, me?.id || '', serverVersion);
            } else {
              broadcastDestinationClear(channel, senderName, me?.id || '', serverVersion);
            }
          },
          refused: (message) =>
            notify({
              id: `dest-refused-${Date.now()}`,
              type: 'destination',
              priority: 'normal',
              title: 'Destination not changed',
              message,
              duration: 4500,
            }),
        });
      } finally {
        tapGuard.release('destination-change');
      }
    },
    [
      appState.destinationLastChange,
      appState.user,
      appState.session?.id,
      tapGuard,
      dispatch,
      channel,
      notify,
    ]
  );

  // Format elapsed time: mm:ss
  // Mini-player transport: stable identities so the memoised card
  // skips re-renders on the screen's tick/position updates. Prev/next
  // invoke the Music tab's registered handlers (same as the drive
  // notification); if none are registered yet, open the Music tab.
  const toggleMusicRef = useRef(handleToggleDriveMusicPlayPause);
  toggleMusicRef.current = handleToggleDriveMusicPlayPause;
  const miniPlayerToggle = useCallback(() => {
    void toggleMusicRef.current();
  }, []);
  const miniPlayerPrevious = useCallback(() => {
    if (!invokeDriveTransport('previous')) setActiveTab('music');
  }, []);
  const miniPlayerNext = useCallback(() => {
    if (!invokeDriveTransport('next')) setActiveTab('music');
  }, []);
  const miniPlayerOpen = useCallback(() => setActiveTab('music'), []);

  const elapsedFormatted = useMemo(() => {
    const mins = Math.floor(effectiveElapsedSeconds / 60);
    const secs = effectiveElapsedSeconds % 60;
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }, [effectiveElapsedSeconds]);

  const partnerChipColor = partnerOffline
    ? colors.onSurfaceVariant
    : statusTextColor(partnerStale ? 'stale' : 'live', isDark);

  return (
    <SafeAreaView
      style={[
        styles.container,
        { backgroundColor: isDark ? colors.bg : colors.background },
      ]}
      edges={isNavigating && !navMinimized ? [] : ['top']}
    >
      <StatusBar
        barStyle={isDark ? 'light-content' : 'dark-content'}
        backgroundColor="transparent"
        translucent
      />
      {/* ── Top Bar (Hidden when navigating full-screen for clean Google Maps-style driving HUD) ── */}
      {(!isNavigating || navMinimized) && (
        <View style={styles.topBar}>
          {isConnected ? (
            // Live partner status chip
            <View style={styles.livePartnerRow}>
              <TouchableOpacity
                hitSlop={PILL_SLOP}
                onPress={openPartnerFromChip}
                activeOpacity={0.8}
                style={[
                  styles.partnerLiveChip,
                  {
                    backgroundColor: isDark
                      ? 'rgba(92, 224, 168, 0.12)'
                      : 'rgba(15, 77, 56, 0.1)',
                    borderColor: isDark
                      ? 'rgba(92, 224, 168, 0.3)'
                      : 'rgba(15, 77, 56, 0.2)',
                  },
                ]}
                accessibilityRole="button"
                accessibilityLabel={`${activePartnerName} ${partnerOffline ? 'is offline' : partnerNoFix ? 'has not sent a location yet' : partnerStale ? 'was last seen a while ago' : 'is live'}. Tap for distance and route options.`}
              >
                <View
                  style={[
                    styles.mintDot,
                    partnerStale && { backgroundColor: partnerOffline ? '#94A3B8' : '#F59E0B' },
                  ]}
                />
                {/* The name gives way, never the status or End. */}
                <Text
                  style={[styles.partnerLiveText, styles.partnerLiveName, { color: partnerChipColor }]}
                  numberOfLines={1}
                >
                  {activePartnerName}
                </Text>
                <Text style={[styles.partnerLiveText, { color: partnerChipColor }]}>
                  {` · ${partnerOffline ? 'offline' : partnerNoFix ? 'waiting' : partnerStale ? 'last seen' : 'live'}`}
                </Text>
              </TouchableOpacity>

              {/* Temporary Status Pill (Coffee, Jamming, etc.) */}
              {partnerStatus && badgeBelongsTo(partnerStatus.fromUserId, effectivePartner?.id) && (
                <View style={[styles.statusBubble, { backgroundColor: colors.cobalt }]}>
                  <Text style={styles.statusBubbleText}>{partnerStatus.emoji}</Text>
                </View>
              )}
            </View>
          ) : (
            // Waiting drive code chip
            <TouchableOpacity
              hitSlop={PILL_SLOP}
              onPress={handleCopyCode}
              activeOpacity={0.8}
              style={[
                styles.driveCodeChip,
                {
                  backgroundColor: isDark ? colors.surface : colors.surface,
                  borderColor: colors.line,
                },
              ]}
              accessibilityRole="button"
              accessibilityLabel={`Drive code ${appState.session?.code}. Tap to copy.`}
            >
              <Text style={[styles.driveCodeText, { color: colors.onBackground }]}>
                {appState.session?.code || '------'}
              </Text>
              <AppIcon
                name={copiedCodeToast ? 'confirm' : 'copy'}
                size={14}
                color={copiedCodeToast ? colors.success : colors.cobalt}
              />
            </TouchableOpacity>
          )}

          {/* Top Right: Theme Toggle, Timer & Close Action */}
          <View style={styles.topRightActions}>
            {isConnected && (
              previewOverrides?.elapsedSeconds != null ? (
                <Text style={[styles.elapsedTimerText, { color: colors.onSurfaceVariant }]}>
                  {elapsedFormatted}
                </Text>
              ) : (
                <ElapsedClockText
                  activatedAt={appState.session?.activatedAt}
                  style={[styles.elapsedTimerText, { color: colors.onSurfaceVariant }]}
                />
              )
            )}

            <TouchableOpacity
              onPress={toggleTheme}
              style={[
                styles.closeBtn,
                {
                  backgroundColor: isDark ? colors.surface : colors.surface,
                  borderColor: colors.line,
                  marginRight: 6,
                },
              ]}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              accessibilityRole="button"
              accessibilityLabel={`Switch to ${isDark ? 'light' : 'dark'} mode`}
            >
              <AppIcon name="theme" size={18} color={colors.onBackground} />
            </TouchableOpacity>

            <TouchableOpacity
              onPress={() => setEndConfirmOpen(true)}
              style={[
                styles.closeBtn,
                {
                  backgroundColor: isDark ? colors.surface : colors.surface,
                  borderColor: colors.line,
                },
              ]}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              accessibilityRole="button"
              accessibilityLabel="End drive"
            >
              <AppIcon name="close" size={20} color={colors.onBackground} />
            </TouchableOpacity>
          </View>
        </View>
      )}

      {/* ── Main Tab Content ────────────────────────────────────── */}
      <View style={styles.content} collapsable={false}>
        {/* Drive Tab Wrapper */}
        <View
          pointerEvents={activeTab === 'drive' ? 'auto' : 'none'}
          style={[
            styles.tabContentWrap,
            { flex: 1 },
            activeTab !== 'drive' && { display: 'none' },
          ]}
        >
          {/* Connection / GPS honesty pills (PR #22): rendered ONLY
              when something is actually wrong — a healthy drive shows
              nothing here at all, so the normal case stays clutter-
              free. Hidden in full-screen navigation, where the map
              owns the whole tab (socket loss there is already covered
              by the reconnecting toast). */}
          {(!isNavigating || navMinimized) &&
            (appState.connectionQuality !== 'live' || appState.gpsWeak || locationOff) && (
              <View style={styles.statusPillRow}>
                {appState.connectionQuality !== 'live' && (
                  <View
                    style={[
                      styles.statusPill,
                      { backgroundColor: colors.surface, borderColor: colors.line },
                    ]}
                  >
                    <View
                      style={[
                        styles.statusPillDot,
                        {
                          backgroundColor:
                            appState.connectionQuality === 'offline'
                              ? '#EF4444'
                              : '#F59E0B',
                        },
                      ]}
                    />
                    <Text style={[styles.statusPillText, { color: colors.onSurface }]}>
                      {appState.connectionQuality === 'offline'
                        ? "You're offline — still tracking, will resync when you're back"
                        : 'Connection weak — positions may be delayed'}
                    </Text>
                  </View>
                )}
                {(appState.gpsWeak || locationOff) && (
                  <View
                    style={[
                      styles.statusPill,
                      { backgroundColor: colors.surface, borderColor: colors.line },
                    ]}
                  >
                    <AppIcon name="info" size={12} color={colors.onSurfaceVariant} />
                    <Text style={[styles.statusPillText, { color: colors.onSurface }]}>
                      {locationOff
                        ? 'Location is off — turn it on so others can see you'
                        : 'GPS weak — position approximate'}
                    </Text>
                  </View>
                )}
              </View>
            )}

          {/* Shared Single DriveMap (Expands in-place to full screen when navigating and not minimized) */}
          <View
            style={[
              isNavigating && !navMinimized
                ? styles.fullscreenMapContainer
                : [styles.embeddedMapContainer, { height: driveMapHeight(windowHeight) }],
            ]}
          >
            {/* The map mounts IMMEDIATELY (DriveMap accepts a null
                location): its style + tiles download while GPS acquires,
                instead of the old gate that showed a placeholder card
                until the first fix and only then started loading the
                map. The acquiring card becomes an overlay. */}
            <DriveMap
              myLocation={myLocation}
              // Puck hides after 2 min without a fix (freshness tick).
              partnerLocation={partnerMapLocation}
              partnerFixMotion={
                selectedIsLegacyPartner
                  ? partnerLocationSlice
                    ? {
                        speedMps: partnerLocationSlice.speedMps,
                        headingDeg: partnerLocationSlice.headingDeg,
                        fixAtMs: partnerLocationSlice.updatedAt,
                      }
                    : null
                  : selectedRecord
                    ? {
                        speedMps: selectedRecord.speedMps,
                        headingDeg: selectedRecord.headingDeg,
                        fixAtMs: selectedRecord.lastFixAt ?? Date.now(),
                      }
                    : null
              }
              pucks={groupPucks}
              onPuckPress={handlePuckPress}
              partnerRouteColor={selectedColor}
              heading={deviceHeading.headingDeg}
              partnerProximity={partner?.proximity}
              partnerName={activePartnerName}
              destination={myDestination}
              // One journey line: meet draws amber only (no competing
              // blue direct line, D1); theirs overlays dashed mint on
              // my direct route; geometry only from a current tag.
              routeGeometry={journeyKind === 'meet' ? null : activeRouteGeometry}
              alternativeRoutes={
                modeControls.alternativesVisible && myRouteTagCurrent
                  ? myRoute?.alternatives
                  : undefined
              }
              selectedRouteId={selectedRouteOption?.id}
              onSelectRoute={handleSelectRoute}
              onPartnerRoutePress={handlePartnerRoutePress}
              isNavigating={isNavigating && !navMinimized}
              focusedTarget={
                partnerMapMode !== 'none'
                  ? 'partner'
                  : myDestination
                    ? 'destination'
                    : isConnected
                      ? 'partner'
                      : 'user'
              }
              partnerRouteGeometry={
                showPartnerRoute && myDestination && theirs.tagCurrent
                  ? theirs.route?.geometry ?? null
                  : null
              }
              meetRouteGeometry={
                partnerMapMode === 'meet' && meet.tagCurrent
                  ? meet.route?.geometry ?? null
                  : null
              }
              meetLegBoundaryIndex={partnerMapMode === 'meet' && meet.tagCurrent ? meet.route?.legBoundaryIndex ?? null : null}
              partnerIsMeetStop={partnerMapMode === 'meet' && !!myDestination}
              partnerStale={partnerStale}
              onPartnerPress={handlePartnerPress}
              mapStyleUrl={activeMapStyleUrl}
              partnerSheetOpen={partnerSheetOpen}
              partnerStatusLine={driverStatusLine(
                freshness,
                partnerLastSeenLabel,
                effectiveDistance != null ? formatDistanceDisplay(effectiveDistance) : null
              )}
              onPartnerSheetOpenChange={setPartnerSheetOpen}
              activeMapStyleId={activeMapStyle.id}
              onSelectMapStyle={selectMapStyle}
              onCycleMapStyle={cycleMapStyle}
              partnerMapMode={partnerMapMode}
              meetAvailable={meetAvailable}
              theirsAvailable={theirsAvailable}
              onNavigateToPartner={handleShowMeetRoute}
              onTheirRoute={handleShowPartnerRoute}
              style={isNavigating && !navMinimized ? styles.fullscreenDriveMap : styles.driveMapBox}
            />
            {/* Partner-route overlay chip: honest status from the
                fetched-for tag; tap retries on error; ✕ exits. Shown
                in fullscreen too — meet must never be invisible
                while it guides (D1/D13). */}
            {showPartnerRoute && myDestination && (
              <View
                style={[
                  styles.partnerRouteChip,
                  isNavigating && !navMinimized
                    ? { top: Math.max(insets.top, 24) + 118 }
                    : null,
                  {
                    backgroundColor: isDark
                      ? 'rgba(15, 23, 42, 0.94)'
                      : 'rgba(255, 255, 255, 0.96)',
                    borderColor: colors.line,
                  },
                ]}
              >
                <View style={styles.partnerRouteChipDot} />
                <TouchableOpacity
                  onPress={theirs.status === 'error' ? theirs.retry : undefined}
                  accessibilityRole={theirs.status === 'error' ? 'button' : undefined}
                  accessibilityLabel={
                    theirs.status === 'error' ? "Retry loading partner's route" : undefined
                  }
                >
                  <Text
                    style={[styles.partnerRouteChipText, { color: colors.onSurface }]}
                    numberOfLines={1}
                  >
                    {theirsChipText({
                      partnerName: activePartnerName,
                      status: theirs.status,
                      durationSeconds: theirs.route?.durationSeconds ?? null,
                      distanceMeters: theirs.route?.distanceMeters ?? null,
                      tagCurrent: theirs.tagCurrent,
                      lastSeenLabel: partnerLastSeenLabel,
                    })}
                    {freshness === 'stale' && partnerLastSeenLabel
                      ? ` · ${partnerLastSeenLabel}`
                      : ''}
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={exitPartnerMode}
                  hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                  accessibilityRole="button"
                  accessibilityLabel={`Hide ${activePartnerName}'s route`}
                >
                  <AppIcon name="close" size={13} color={colors.onSurfaceVariant} />
                </TouchableOpacity>
              </View>
            )}
            {partnerMapMode === 'meet' && (
              <View
                style={[
                  styles.partnerRouteChip,
                  isNavigating && !navMinimized
                    ? { top: Math.max(insets.top, 24) + 118 }
                    : null,
                  {
                    backgroundColor: isDark
                      ? 'rgba(15, 23, 42, 0.94)'
                      : 'rgba(255, 255, 255, 0.96)',
                    borderColor: colors.line,
                  },
                ]}
              >
                <View style={[styles.partnerRouteChipDot, { backgroundColor: '#F59E0B' }]} />
                <TouchableOpacity
                  onPress={meet.status === 'error' ? meet.retry : undefined}
                  accessibilityRole={meet.status === 'error' ? 'button' : undefined}
                  accessibilityLabel={
                    meet.status === 'error' ? 'Retry loading meet route' : undefined
                  }
                >
                  <Text
                    style={[styles.partnerRouteChipText, { color: colors.onSurface }]}
                    numberOfLines={1}
                  >
                    {meetChipText({
                      partnerName: activePartnerName,
                      status: metPartner ? 'together' : meet.status,
                      durationSeconds: meet.route?.durationSeconds ?? null,
                      distanceMeters: meet.route?.distanceMeters ?? null,
                      detourSeconds: meetDetourSeconds,
                      hasDestination: !!myDestination,
                      tagCurrent: meet.tagCurrent,
                      lastSeenLabel: partnerLastSeenLabel,
                    })}
                    {metPartner && effectiveDistance != null
                      ? ` · ${formatDistanceDisplay(effectiveDistance)}`
                      : freshness === 'stale' && partnerLastSeenLabel
                        ? ` · ${partnerLastSeenLabel}`
                        : ''}
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={exitPartnerMode}
                  hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                  accessibilityRole="button"
                  accessibilityLabel="Exit meet mode"
                >
                  <AppIcon name="close" size={13} color={colors.onSurfaceVariant} />
                </TouchableOpacity>
              </View>
            )}
            {partnerMapMode === 'meet' && meetFinalApproach.active && (
              <View
                style={[
                  styles.finalApproachChip,
                  isNavigating && !navMinimized
                    ? { top: Math.max(insets.top, 24) + 166 }
                    : null,
                  {
                    backgroundColor: isDark
                      ? 'rgba(15, 23, 42, 0.94)'
                      : 'rgba(255, 255, 255, 0.96)',
                    borderColor: colors.line,
                  },
                ]}
                accessibilityLabel={
                  meetFinalApproach.direction
                    ? `${activePartnerName} is ${formatDistanceDisplay(meetFinalApproach.distanceMeters ?? 0)}, ${meetFinalApproach.direction}`
                    : `${activePartnerName} is ${formatDistanceDisplay(meetFinalApproach.distanceMeters ?? 0)} away`
                }
              >
                {meetFinalApproach.relativeDeg != null ? (
                  <View
                    style={{
                      transform: [
                        {
                          rotate: `${navigateIconRotationDeg(
                            meetFinalApproach.relativeDeg
                          )}deg`,
                        },
                      ],
                      opacity: meetFinalApproach.freshness === 'live' ? 1 : 0.5,
                    }}
                  >
                    <AppIcon name="navigate" size={20} color="#F59E0B" />
                  </View>
                ) : (
                  <AppIcon name="location" size={20} color="#F59E0B" />
                )}
                <Text
                  style={[styles.partnerRouteChipText, { color: colors.onSurface }]}
                  numberOfLines={2}
                >
                  {formatDistanceDisplay(meetFinalApproach.distanceMeters ?? 0)}
                  {meetFinalApproach.direction
                    ? ` · ${meetFinalApproach.direction}`
                    : meetFinalApproach.withinError
                      ? ' · very close, look around'
                      : ''}
                  {meetFinalApproach.freshness !== 'live' && partnerLastSeenLabel
                    ? ` · ${partnerLastSeenLabel}`
                    : ''}
                  {meetFinalApproach.weakGps ? ' · GPS weak' : ''}
                  {deviceHeading.needsCalibration
                    ? ' · wave phone in a figure-8 to calibrate compass'
                    : ''}
                </Text>
              </View>
            )}
            {!myLocation && (
              <View style={[styles.locPendingCard, styles.locPendingOverlay, { backgroundColor: isDark ? colors.surface : colors.surface, borderColor: colors.line }]}>
                <ActivityIndicator size="small" color={colors.cobalt} style={{ marginBottom: Spacing.xs }} />
                <Text style={[styles.locPendingTitle, { color: colors.onBackground }]}>
                  {locationDenied ? 'Location permission is off' : 'Acquiring live GPS location...'}
                </Text>
                <Text style={[styles.locPendingSub, { color: colors.onSurfaceVariant }]}>
                  {locationDenied
                    ? 'Allow location to see your position and routes'
                    : 'Map is loading while we find you'}
                </Text>
              </View>
            )}

            {/* When navigation is expanded, overhead maneuver HUD card (Matching Image 1) */}
            {isNavigating && !navMinimized && (
              <View
                onLayout={(e) =>
                  setBannerTop(e.nativeEvent.layout.y + e.nativeEvent.layout.height + 8)
                }
                style={[
                  styles.navOverheadCardGreen,
                  {
                    top: Math.max(insets.top, 24) + 10,
                  },
                ]}
              >
                <View style={styles.navManeuverRow}>
                  <View style={styles.navManeuverIconBadgeGreen}>
                    <AppIcon name={navView.icon} size={28} color="#FFFFFF" />
                  </View>
                  <View
                    style={{ flex: 1, marginLeft: 14 }}
                    accessible
                    accessibilityLiveRegion="polite"
                  >
                    <Text style={styles.navInstructionTextGreen} numberOfLines={2}>
                      {navView.title}
                    </Text>
                    {navView.distance ? (
                      <Text style={styles.navNextStepSubText}>{navView.distance}</Text>
                    ) : null}
                    {navView.then ? (
                      <View style={styles.navNextStepSubRow}>
                        <Text style={styles.navNextStepSubLabel}>Then</Text>
                        <AppIcon
                          name={navView.then.icon}
                          size={14}
                          color="#A7F3D0"
                          style={{ marginHorizontal: 4 }}
                        />
                        <Text style={styles.navNextStepSubText} numberOfLines={1}>
                          {navView.then.text}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                  {/* Voice guidance toggle */}
                  <TouchableOpacity
                    onPress={() => {
                      if (navVoiceEnabled) stopGuidance();
                      saveVoiceGuidance(!navVoiceEnabled);
                      setNavVoiceEnabled(!navVoiceEnabled);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={navVoiceEnabled ? 'Mute voice guidance' : 'Unmute voice guidance'}
                    hitSlop={{ top: 13, bottom: 13, left: 13, right: 13 }}
                    style={{ marginLeft: 10 }}
                  >
                    <AppIcon name={navVoiceEnabled ? 'volume' : 'mute'} size={22} color="#FFFFFF" />
                  </TouchableOpacity>
                </View>
              </View>
            )}

            {/* When navigation is expanded, Bottom Navigation HUD Strip (Matching Image 1) */}
            {isNavigating && !navMinimized && (
              <View
                style={[
                  styles.navBottomBarGoogle,
                  {
                    bottom: Math.max(insets.bottom, 16),
                    backgroundColor: isDark ? 'rgba(15, 23, 42, 0.98)' : 'rgba(255, 255, 255, 0.98)',
                    borderColor: colors.line,
                  },
                ]}
              >
                {/* ✕ Button on Left: Immediately exits navigation and restores map overview */}
                <TouchableOpacity
                  onPress={() => stopNavigation()}
                  style={[
                    styles.navExitCircleBtn,
                    {
                      backgroundColor: isDark ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.06)',
                      borderColor: colors.line,
                    },
                  ]}
                  accessibilityRole="button"
                  accessibilityLabel="Exit navigation"
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                >
                  <AppIcon name="close" size={22} color={colors.onBackground} />
                </TouchableOpacity>

                {/* Center: remaining distance. Drive-time estimates were
                    removed app-wide: they come from free OSM engines with
                    no traffic data and were consistently wrong vs reality. */}
                <View style={styles.navEtaCenterWrap}>
                  <View style={styles.navEtaRow}>
                    <Text style={styles.navDurationGreen}>
                      {navArrived
                        ? 'Arrived'
                        : navProgress
                        ? formatNavDistance(navProgress.remainingDistanceMeters)
                        : formatNavDistance(activeDistanceMeters)}
                    </Text>
                    <AppIcon name="leaf" size={15} color="#22C55E" style={{ marginLeft: 5 }} />
                  </View>
                  <Text style={[styles.navDistanceEtaSub, { color: colors.onSurfaceVariant }]}>
                    {navArrived
                      ? journeyKind === 'meet' && !myDestination
                        ? `Together with ${activePartnerName}`
                        : 'You have reached your destination'
                      : journeyKind === 'meet'
                        ? myDestination
                          ? `remaining · via ${activePartnerName}`
                          : `remaining to ${activePartnerName}`
                        : 'remaining'}
                  </Text>
                </View>

                {/* Right: Go back to map overview */}
                <TouchableOpacity
                  onPress={() => {
                    LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
                    setNavMinimized(true);
                  }}
                  style={[
                    styles.navExitCircleBtn,
                    {
                      backgroundColor: isDark ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.06)',
                      borderColor: colors.line,
                    },
                  ]}
                  accessibilityRole="button"
                  accessibilityLabel="Go back to map overview"
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                >
                  <AppIcon name="back" size={20} color={colors.onBackground} />
                </TouchableOpacity>
              </View>
            )}
          </View>

          {/* When NOT navigating full-screen, show standard scrollable overview */}
          {(!isNavigating || navMinimized) && (
            <ScrollView
              style={styles.driveScroll}
              contentContainerStyle={[
                styles.driveScrollContent,
                { paddingBottom: 160 + Math.max(insets.bottom, 12) },
              ]}
              showsVerticalScrollIndicator={false}
            >
              {/* If navigation is active but minimized, show Tap-to-Expand banner */}
              {isNavigating && navMinimized && (
                <TouchableOpacity
                  onPress={() => {
                    LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
                    setNavMinimized(false);
                  }}
                  style={[styles.navMinimizedBanner, { backgroundColor: colors.cobaltFill }]}
                  activeOpacity={0.85}
                  accessibilityRole="button"
                  accessibilityLabel="Tap to expand full-screen navigation"
                >
                  <AppIcon name="navigate" size={18} color="#FFFFFF" style={{ marginRight: 10 }} />
                  <View style={{ flex: 1 }}>
                    <Text style={styles.navMinimizedBannerTitle}>Navigation in progress</Text>
                    <Text style={styles.navMinimizedBannerSub} numberOfLines={1}>
                      {`${navView.title}${navView.distance ? ` · ${navView.distance}` : ''} · Tap to expand`}
                    </Text>
                  </View>
                </TouchableOpacity>
              )}

              {/* Destination card + Start Navigation (PR #39) */}
              {myDestination ? (
                <View style={[styles.routeCard, { backgroundColor: isDark ? colors.surface : colors.surface, borderColor: colors.line }]}>
                  <View style={styles.routeCardHeader}>
                    <View style={styles.routeDestInfo}>
                      <View style={[styles.destBadge, { backgroundColor: colors.cobalt }]}>
                        <AppIcon name="destination" size={18} color="#FFFFFF" />
                      </View>
                      <View style={{ flex: 1, marginLeft: 10 }}>
                        <Text style={[styles.routeDestTitle, { color: colors.onBackground }]} numberOfLines={1}>
                          {myDestination.name}
                        </Text>
                        <Text style={[styles.routeMetricsText, { color: colors.onSurfaceVariant }]} numberOfLines={1}>
                          {destinationAttributionLabel(
                            appState.destinationLastChange,
                            appState.user?.id
                          )}
                        </Text>
                        <Text style={[styles.routeMetricsText, { color: colors.onSurfaceVariant }]} numberOfLines={1}>
                          {destinationSubtitle({
                            route: journeyOption ?? journeyRoute,
                            nowMs: nowTick,
                            updating: journeyUpdating,
                            viaPartnerName:
                              journeyKind === 'meet' ? activePartnerName : null,
                          })}
                        </Text>
                      </View>
                    </View>

                    <TouchableOpacity
                      onPress={() => setDestModalOpen(true)}
                      disabled={tapGuard.isBusy('destination-change')}
                      style={[styles.changeDestBtn, { borderColor: colors.line, opacity: tapGuard.isBusy('destination-change') ? 0.55 : 1 }]}
                      hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                      accessibilityRole="button"
                      accessibilityLabel="Change destination"
                    >
                      <AppIcon name="swap" size={13} color={colors.cobalt} style={{ marginRight: 5 }} />
                      <Text style={[styles.changeDestBtnText, { color: colors.cobalt }]}>Change</Text>
                    </TouchableOpacity>
                  </View>

                  {modeControls.viewOnly && (
                    <Text
                      style={[styles.routeMetricsText, { color: colors.onSurfaceVariant, marginTop: 8 }]}
                      accessibilityLabel={theirsViewBannerText(activePartnerName)}
                    >
                      {theirsViewBannerText(activePartnerName)}
                    </Text>
                  )}

                  {/* Start / Expand Navigation Button. In theirs
                      view it relabels to exit-the-view-first: one
                      tap exits, a second deliberate tap starts
                      mine — never a switch onto their route. */}
                  <View style={styles.routeActionRow}>
                    <AppButton
                      title={
                        modeControls.startButton === 'expand'
                          ? 'Expand Navigation'
                          : modeControls.startButton === 'exit-view-to-start'
                            ? 'Exit view to start yours'
                            : journeyKind === 'meet'
                              ? `Start Navigation via ${activePartnerName}`
                              : 'Start Navigation'
                      }
                      disabled={
                        (modeControls.startButton !== 'exit-view-to-start' &&
                          !isNavigating &&
                          activeSteps.length === 0) ||
                        tapGuard.isBusy('start-navigation')
                      }
                      size="md"
                      variant="primary"
                      icon="navigate"
                      onPress={() => {
                        if (modeControls.startButton === 'expand') {
                          LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
                          setNavMinimized(false);
                        } else if (modeControls.startButton === 'exit-view-to-start') {
                          exitPartnerMode();
                        } else {
                          startNavigation();
                        }
                      }}
                      accessibilityLabel={
                        modeControls.startButton === 'exit-view-to-start'
                          ? `Exit viewing ${activePartnerName}'s route to start your own navigation`
                          : 'Start in-app road navigation'
                      }
                      textStyle={{ color: sageBtn.color }}
                      style={[
                        styles.sageWashBtn,
                        {
                          backgroundColor: sageBtn.backgroundColor,
                          borderColor: sageBtn.borderColor,
                        },
                        modeControls.startButton !== 'exit-view-to-start' &&
                        !isNavigating &&
                        activeSteps.length === 0
                          ? styles.sageWashBtnDisabled
                          : null,
                      ]}
                    />
                  </View>
                </View>
              ) : partnerMapMode === 'meet' ? (
                <View style={[styles.routeCard, { backgroundColor: colors.surface, borderColor: colors.line }]}>
                  <View style={styles.routeCardHeader}>
                    <View style={styles.routeDestInfo}>
                      <View style={[styles.destBadge, { backgroundColor: '#F59E0B' }]}>
                        <AppIcon name="navigate" size={18} color="#FFFFFF" />
                      </View>
                      <View style={{ flex: 1, marginLeft: 10 }}>
                        <Text style={[styles.routeDestTitle, { color: colors.onBackground }]} numberOfLines={1}>
                          Meeting {activePartnerName}
                        </Text>
                        <Text style={[styles.routeMetricsText, { color: colors.onSurfaceVariant }]}>
                          {metPartner
                            ? `Together · ${formatDistanceDisplay(effectiveDistance)}`
                            : journeyUpdating
                              ? 'Updating route…'
                              : journeyRoute
                                ? `${activeDistanceKm} km to ${activePartnerName}`
                                : 'Route unavailable — tap the chip to retry'}
                        </Text>
                      </View>
                    </View>
                    <TouchableOpacity
                      onPress={() => setDestModalOpen(true)}
                      disabled={tapGuard.isBusy('destination-change')}
                      style={[styles.changeDestBtn, { borderColor: colors.line, opacity: tapGuard.isBusy('destination-change') ? 0.55 : 1 }]}
                      hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    >
                      <Text style={[styles.changeDestBtnText, { color: colors.cobalt }]}>Add destination</Text>
                    </TouchableOpacity>
                  </View>
                  <View style={styles.routeActionRow}>
                    <AppButton
                      title={
                        isNavigating
                          ? 'Expand Navigation'
                          : `Start Navigation to ${activePartnerName}`
                      }
                      disabled={(!isNavigating && activeSteps.length === 0) || tapGuard.isBusy('start-navigation')}
                      size="md"
                      variant="primary"
                      icon="navigate"
                      onPress={() => {
                        if (isNavigating) {
                          LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
                          setNavMinimized(false);
                        } else {
                          startNavigation();
                        }
                      }}
                      accessibilityLabel={`Start navigation to ${activePartnerName}`}
                      textStyle={{ color: sageBtn.color }}
                      style={[
                        styles.sageWashBtn,
                        {
                          backgroundColor: sageBtn.backgroundColor,
                          borderColor: sageBtn.borderColor,
                        },
                        !isNavigating && activeSteps.length === 0
                          ? styles.sageWashBtnDisabled
                          : null,
                      ]}
                    />
                  </View>
                </View>
              ) : (
                <TouchableOpacity
                  onPress={() => setDestModalOpen(true)}
                  disabled={tapGuard.isBusy('destination-change')}
                  style={[styles.addDestPrompt, { backgroundColor: isDark ? colors.surface : colors.surface, borderColor: colors.line, opacity: tapGuard.isBusy('destination-change') ? 0.55 : 1 }]}
                  activeOpacity={0.88}
                  accessibilityRole="button"
                  accessibilityLabel="Set destination"
                >
                  <View style={[styles.addDestIconCircle, { backgroundColor: isDark ? 'rgba(77, 116, 255, 0.15)' : 'rgba(27, 70, 245, 0.1)' }]}>
                    <AppIcon name="destination" size={20} color={colors.cobalt} />
                  </View>
                  <View style={{ flex: 1, marginLeft: 12 }}>
                    <Text style={[styles.addDestTitle, { color: colors.onBackground }]}>
                      Where are you heading?
                    </Text>
                    <Text style={[styles.addDestSubtitle, { color: colors.onSurfaceVariant }]}>
                      Set a destination to see the route and start navigation
                    </Text>
                  </View>
                  <AppIcon name="navigate" size={18} color={colors.muted} />
                </TouchableOpacity>
              )}

              {/* Group roster chips (Phase 2): join order, tap to
                  select the member the card/meet/theirs target. */}
              {isGroupDrive && rosterOthers.length > 0 && (
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  style={styles.rosterChipsScroll}
                  contentContainerStyle={styles.rosterChipsRow}
                >
                  {rosterOthers.map((record) => {
                    const memberFreshness = participantFreshness(record, nowTick);
                    const memberColor = participantColor(record, {
                      isLegacyPartner: record.userId === partnerSlice?.id,
                      isDark,
                    });
                    const isSelected = record.userId === selectedRecord?.userId;
                    const distance =
                      myLocation && record.location
                        ? formatParticipantDistance(
                            distanceMetersBetween(myLocation, record.location)
                          )
                        : null;
                    const memberStatus =
                      memberFreshness === 'live'
                        ? distance
                          ? `${distance} away`
                          : 'live'
                        : participantLastSeenLabel(record, nowTick);
                    return (
                      <TouchableOpacity
                        key={record.userId}
                        onPress={() => handleSelectParticipant(record.userId)}
                        activeOpacity={0.85}
                        style={[
                          styles.rosterChip,
                          {
                            backgroundColor: colors.surface,
                            borderColor: isSelected ? memberColor : colors.line,
                            borderWidth: isSelected ? 2 : 1,
                          },
                        ]}
                        accessibilityRole="button"
                        accessibilityState={{ selected: isSelected }}
                        accessibilityLabel={`Select ${record.displayName}, ${memberStatus}`}
                      >
                        <View
                          style={[
                            styles.rosterChipAvatar,
                            { backgroundColor: memberColor },
                          ]}
                        >
                          <Text style={styles.rosterChipAvatarText}>
                            {(record.displayName.trim().charAt(0) || 'D').toUpperCase()}
                          </Text>
                        </View>
                        <View>
                          <Text
                            style={[styles.rosterChipName, { color: colors.onBackground }]}
                            numberOfLines={1}
                          >
                            {record.displayName}
                            {record.role === 'host' ? ' · host' : ''}
                          </Text>
                          <Text
                            style={[styles.rosterChipSub, { color: colors.onSurfaceVariant }]}
                            numberOfLines={1}
                          >
                            {memberStatus}
                          </Text>
                        </View>
                        <View
                          style={[
                            styles.rosterDot,
                            {
                              backgroundColor:
                                memberFreshness === 'live'
                                  ? '#22C55E'
                                  : memberFreshness === 'offline' ||
                                      memberFreshness === 'none'
                                    ? '#94A3B8'
                                    : '#F59E0B',
                            },
                          ]}
                        />
                      </TouchableOpacity>
                    );
                  })}
                </ScrollView>
              )}

              {/* Partner card (PR #39 approved layout) */}
              {isConnected ? (
                <View
                  style={[styles.partnerBox, { backgroundColor: colors.surface, borderColor: colors.line }]}
                >
                  <TouchableOpacity
                    onPress={handlePartnerPress}
                    activeOpacity={0.85}
                    style={styles.partnerCardHeaderRow}
                    accessibilityRole="button"
                    accessibilityLabel={`${activePartnerName} ${partnerStale ? 'last seen' : 'is live'}. Tap for route options.`}
                  >
                    <View
                      style={[
                        styles.partnerAvatar,
                        selectedColor
                          ? { backgroundColor: selectedColor }
                          : null,
                      ]}
                    >
                      <Text style={styles.partnerAvatarText}>
                        {(activePartnerName?.trim()?.charAt(0) || 'P').toUpperCase()}
                      </Text>
                    </View>
                    <View style={{ flex: 1, marginLeft: 12 }}>
                      <Text style={[styles.partnerBoxTitle, { color: colors.onBackground }]} numberOfLines={1}>
                        {activePartnerName}
                      </Text>
                      <Text
                        style={[styles.partnerCardSubtitle, { color: colors.onSurfaceVariant }]}
                        numberOfLines={1}
                      >
                        {partnerSubtitle({
                          distanceMeters: effectiveDistance,
                          partnerDurationSeconds:
                            theirs.tagCurrent && theirs.route
                              ? theirs.route.durationSeconds
                              : null,
                          myDurationSeconds:
                            selectedRouteOption?.durationSeconds ??
                            myRoute?.durationSeconds ??
                            null,
                          nowMs: nowTick,
                          staleLabel: partnerStale ? partnerLastSeenLabel : null,
                        })}
                      </Text>
                    </View>
                    <View style={styles.partnerLiveWrap}>
                      <View
                        style={[
                          styles.partnerLiveDot,
                          {
                            backgroundColor: partnerOffline
                              ? '#94A3B8'
                              : partnerStale
                                ? '#F59E0B'
                                : '#22C55E',
                          },
                        ]}
                      />
                      <Text
                        style={[
                          styles.partnerLiveLabelText,
                          {
                            color: partnerOffline
                              ? colors.onSurfaceVariant
                              : statusTextColor(partnerStale ? 'stale' : 'live', isDark),
                          },
                        ]}
                      >
                        {partnerOffline ? 'Offline' : partnerNoFix ? 'Waiting' : partnerStale ? 'Last seen' : 'Live'}
                      </Text>
                    </View>
                  </TouchableOpacity>
                  {partner?.locationMocked && (
                    <View
                      style={[
                        styles.testLocationChip,
                        {
                          backgroundColor: isDark
                            ? 'rgba(255, 255, 255, 0.08)'
                            : 'rgba(10, 18, 48, 0.06)',
                          borderColor: colors.line,
                        },
                      ]}
                    >
                      <AppIcon name="info" size={12} color={colors.onSurfaceVariant} />
                      <Text
                        style={[styles.testLocationChipText, { color: colors.onSurfaceVariant }]}
                      >
                        Test location
                      </Text>
                    </View>
                  )}
                  <View style={styles.partnerCardBtnRow}>
                    <TouchableOpacity
                      onPress={handleShowMeetRoute}
                      disabled={tapGuard.isBusy('partner-mode')}
                      activeOpacity={0.85}
                      style={[styles.partnerCardBtn, { backgroundColor: sageBtn.backgroundColor, borderColor: sageBtn.borderColor, borderWidth: 1, opacity: tapGuard.isBusy('partner-mode') ? 0.55 : 1 }]}
                      accessibilityRole="button"
                      accessibilityState={{ selected: partnerMapMode === 'meet' }}
                      accessibilityLabel={
                        partnerMapMode === 'meet'
                          ? `Exit meet mode with ${activePartnerName}`
                          : `Navigate to ${activePartnerName}`
                      }
                    >
                      <Text style={[styles.partnerCardBtnText, { color: sageBtn.color }]} numberOfLines={1}>
                        {partnerMapMode === 'meet'
                          ? 'Exit meet'
                          : `Navigate to ${activePartnerName}`}
                      </Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      onPress={handleShowPartnerRoute}
                      disabled={tapGuard.isBusy('partner-mode')}
                      activeOpacity={0.85}
                      style={[styles.partnerCardBtn, { backgroundColor: ghostBtn.backgroundColor, borderColor: ghostBtn.borderColor, borderWidth: 1, opacity: tapGuard.isBusy('partner-mode') ? 0.55 : 1 }]}
                      accessibilityRole="button"
                      accessibilityState={{ selected: partnerMapMode === 'theirs' }}
                      accessibilityLabel={
                        partnerMapMode === 'theirs'
                          ? `Hide ${activePartnerName}'s route`
                          : `Show ${activePartnerName}'s route`
                      }
                    >
                      <Text style={[styles.partnerCardBtnText, { color: ghostBtn.color }]} numberOfLines={1}>
                        {partnerMapMode === 'theirs' ? 'Hide route' : 'Their route'}
                      </Text>
                    </TouchableOpacity>
                  </View>
                </View>
              ) : (
                <View style={[styles.waitingHeroBanner, { backgroundColor: colors.surface, borderColor: colors.line }]}>
                  <View style={styles.waitingHeroLeft}>
                    <View style={[styles.waitingPulseDot, { backgroundColor: colors.cobalt }]} />
                    <AppIcon name="partner" size={20} color={colors.cobalt} style={{ marginRight: 10 }} />
                    <View style={{ flex: 1 }}>
                      <Text style={[styles.waitingHeroTitle, { color: colors.onBackground }]}>
                        {isGroupDrive
                          ? 'Waiting for drivers to join'
                          : 'Waiting for partner to join'}
                      </Text>
                      <Text style={[styles.waitingHeroSubtitle, { color: colors.onSurfaceVariant }]}>
                        Drive code: {appState.session?.code || '------'}
                        {isGroupDrive
                          ? ` · ${appState.participants.length} of ${appState.session?.maxParticipants ?? 2} joined`
                          : ''}
                      </Text>
                    </View>
                  </View>
                  <TouchableOpacity
                    hitSlop={PILL_SLOP}
                    onPress={handleShareInvite}
                    style={[styles.sharePillBtn, { backgroundColor: colors.cobaltFill }]}
                    accessibilityRole="button"
                    accessibilityLabel="Share code"
                  >
                    <AppIcon name="share" size={16} color="#FFFFFF" style={{ marginRight: 6 }} />
                    <Text style={styles.sharePillText}>Share</Text>
                  </TouchableOpacity>
                </View>
              )}

              {/* Group roster rows + host code controls (Phase 2) */}
              {isGroupDrive && (
                <View
                  style={[styles.rosterCard, { backgroundColor: colors.surface, borderColor: colors.line }]}
                >
                  <Text style={[styles.rosterCardTitle, { color: colors.onBackground }]}>
                    {rosterSummary(
                      appState.participants,
                      myUserId,
                      nowTick,
                      myLocation
                    )}
                  </Text>
                  {appState.participants.map((record) => {
                    const isMe = record.userId === myUserId;
                    const memberFreshness = participantFreshness(record, nowTick);
                    const memberColor = participantColor(record, {
                      isLegacyPartner: record.userId === partnerSlice?.id,
                      isDark,
                    });
                    const isSelected = record.userId === selectedRecord?.userId;
                    const distance =
                      !isMe && myLocation && record.location
                        ? formatParticipantDistance(
                            distanceMetersBetween(myLocation, record.location)
                          )
                        : null;
                    const memberStatus =
                      memberFreshness === 'live'
                        ? distance
                          ? `${distance} away`
                          : 'live'
                        : participantLastSeenLabel(record, nowTick);
                    return (
                      <TouchableOpacity
                        key={record.userId}
                        onPress={() => {
                          if (!isMe) handleSelectParticipant(record.userId);
                        }}
                        disabled={isMe}
                        activeOpacity={0.85}
                        style={[
                          styles.rosterRow,
                          isSelected && !isMe
                            ? { backgroundColor: isDark ? 'rgba(255,255,255,0.06)' : 'rgba(10,18,48,0.05)' }
                            : null,
                        ]}
                        accessibilityRole="button"
                        accessibilityState={{ selected: isSelected }}
                        accessibilityLabel={
                          isMe
                            ? `${record.displayName}, you`
                            : `Select ${record.displayName}, ${memberStatus}`
                        }
                      >
                        <View
                          style={[
                            styles.rosterChipAvatar,
                            { backgroundColor: isMe ? colors.cobalt : memberColor },
                          ]}
                        >
                          <Text style={styles.rosterChipAvatarText}>
                            {(record.displayName.trim().charAt(0) || 'D').toUpperCase()}
                          </Text>
                        </View>
                        <View style={{ flex: 1, marginLeft: 10 }}>
                          <Text
                            style={[styles.rosterChipName, { color: colors.onBackground }]}
                            numberOfLines={1}
                          >
                            {record.displayName}
                            {isMe ? ' (you)' : ''}
                            {record.role === 'host' ? ' · host' : ''}
                            {partnerMapMode === 'meet' && isSelected && !isMe
                              ? ' · meeting'
                              : ''}
                          </Text>
                          <Text
                            style={[styles.rosterChipSub, { color: colors.onSurfaceVariant }]}
                            numberOfLines={1}
                          >
                            {isMe
                              ? 'Sharing your location with the group'
                              : memberFreshness === 'live'
                                ? distance
                                  ? `${distance} away · live`
                                  : 'live'
                                : participantLastSeenLabel(record, nowTick)}
                          </Text>
                        </View>
                        {!isMe && (
                          <View
                            style={[
                              styles.rosterDot,
                              {
                                backgroundColor:
                                  memberFreshness === 'live'
                                    ? '#22C55E'
                                    : memberFreshness === 'offline' ||
                                        memberFreshness === 'none'
                                      ? '#94A3B8'
                                      : '#F59E0B',
                              },
                            ]}
                          />
                        )}
                      </TouchableOpacity>
                    );
                  })}
                  <Text
                    style={[styles.rosterConsent, { color: colors.onSurfaceVariant }]}
                  >
                    {GROUP_LOCATION_CONSENT_SHORT}
                  </Text>
                  {isHost && (
                    <View style={styles.hostCodeRow}>
                      <View style={{ flex: 1 }}>
                        <Text style={[styles.rosterChipName, { color: colors.onBackground }]}>
                          Code {appState.session?.code || '------'}
                          {appState.session?.codeLocked ? ' · joins locked' : ''}
                        </Text>
                        <Text style={[styles.rosterChipSub, { color: colors.onSurfaceVariant }]}>
                          {appState.participants.length} of{' '}
                          {appState.session?.maxParticipants ?? 2} joined
                        </Text>
                      </View>
                      <TouchableOpacity
                        hitSlop={PILL_SLOP}
                        onPress={handleToggleCodeLock}
                        disabled={codeActionBusy !== null}
                        activeOpacity={0.85}
                        style={[
                          styles.hostCodeBtn,
                          {
                            backgroundColor: ghostBtn.backgroundColor,
                            borderColor: ghostBtn.borderColor,
                            opacity: codeActionBusy ? 0.55 : 1,
                          },
                        ]}
                        accessibilityRole="button"
                        accessibilityLabel={
                          appState.session?.codeLocked
                            ? 'Unlock joins'
                            : 'Lock joins'
                        }
                      >
                        <Text style={[styles.hostCodeBtnText, { color: ghostBtn.color }]}>
                          {codeActionBusy === 'lock'
                            ? 'Working…'
                            : appState.session?.codeLocked
                              ? 'Unlock joins'
                              : 'Lock joins'}
                        </Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        hitSlop={PILL_SLOP}
                        onPress={handleRotateCode}
                        disabled={codeActionBusy !== null}
                        activeOpacity={0.85}
                        style={[
                          styles.hostCodeBtn,
                          {
                            backgroundColor: ghostBtn.backgroundColor,
                            borderColor: ghostBtn.borderColor,
                            opacity: codeActionBusy ? 0.55 : 1,
                          },
                        ]}
                        accessibilityRole="button"
                        accessibilityLabel="Make a new drive code"
                      >
                        <Text style={[styles.hostCodeBtnText, { color: ghostBtn.color }]}>
                          {codeActionBusy === 'rotate' ? 'Working…' : 'New code'}
                        </Text>
                      </TouchableOpacity>
                    </View>
                  )}
                </View>
              )}

              {/* Music mini-player (PR #39) */}
              {appState.music.currentSong && (
                <DriveMusicMiniPlayer
                  title={appState.music.currentSong.title}
                  subtitle={
                    appState.music.syncStatus === 'synced' && isConnected
                      ? `Synced with ${activePartnerName} · ${
                          appState.music.currentSong.source === 'youtube'
                            ? 'YouTube'
                            : appState.music.currentSong.source === 'spotify'
                              ? 'Spotify'
                              : 'Audius'
                        }`
                      : appState.music.currentSong.artist || 'Now playing'
                  }
                  thumbnail={appState.music.currentSong.thumbnail || ''}
                  isPlaying={appState.music.isPlaying}
                  isDark={isDark}
                  surface={colors.surface}
                  line={colors.line}
                  onOpen={miniPlayerOpen}
                  onToggle={miniPlayerToggle}
                  onPrevious={miniPlayerPrevious}
                  onNext={miniPlayerNext}
                />
              )}

              {/* Quick vibes bar (PR-6: extracted to DriverVibeBar,
                  rendered identically on Drive here and pinned above
                  the dock on Music; same handlers, no new send path) */}
              <DriverVibeBar
                testID="drive-vibe-bar"
                isDark={isDark}
                lineColor={colors.line}
                cobaltColor={colors.cobalt}
                textColor={colors.textPrimary}
                onSendVibe={handleSendDriverVibe}
                sendsToEveryone={rosterOthers.length > 1}
                onSendFailed={handleQuickVibeFailed}
                onMore={openStatusSheet}
                style={styles.driveVibeBarSpacing}
              />
            </ScrollView>
          )}
        </View>

        {/* Music Tab: lazy-mounted on first visit, then kept mounted
            (persistent offscreen when on Drive tab, zero background audio
            interruption). Pinned to StyleSheet.absoluteFillObject so Yoga
            always bounds MusicTab's FlatList to the visible viewport
            instead of growing to unbounded intrinsic content height when
            hidden (which caused Android ScrollView to freeze mid-list). */}
        <View
          collapsable={false}
          pointerEvents={activeTab === 'music' ? 'auto' : 'none'}
          importantForAccessibility={activeTab === 'music' ? 'auto' : 'no-hide-descendants'}
          style={[
            styles.musicLayer,
            activeTab !== 'music' && styles.hiddenTabContent,
          ]}
        >
          {hasVisitedMusicTab && (
            <MusicTab bottomContentPadding={musicListBottomPadding(insets.bottom)} />
          )}
        </View>
      </View>

      {/* ── Quick vibes bar on Music (PR-6, plan §6 option 1): the
          same DriverVibeBar as Drive, pinned above the dock, same
          handleSendDriverVibe + screen-level StatusSheet below.
          Hiding rules match the dock: keyboard open or navigating
          full-screen hides both. MusicTab's bottom padding is
          sized for bar+dock so the last row scrolls clear. ── */}
      {shouldShowMusicVibeBar({
        activeTab,
        isKeyboardVisible,
        isNavigating,
        navMinimized,
      }) && (
        <DriverVibeBar
          testID="music-vibe-bar"
          isDark={isDark}
          lineColor={colors.line}
          cobaltColor={colors.cobalt}
          textColor={colors.textPrimary}
          onSendVibe={handleSendDriverVibe}
          sendsToEveryone={rosterOthers.length > 1}
          onSendFailed={handleQuickVibeFailed}
          onMore={openStatusSheet}
          style={musicVibeBarStyle}
        />
      )}

      {/* ── 2027 Floating Bottom Dock (hidden when keyboard is open or navigating full-screen) ── */}
      {!isKeyboardVisible && (!isNavigating || navMinimized) && (
        <View
          pointerEvents="box-none"
          style={[styles.dockContainer, { paddingBottom: Math.max(insets.bottom, 12) }]}
        >
          {/* Subtle gradient scrim to smoothly fade out scrolling items behind dock */}
          <LinearGradient
            colors={[
              'rgba(0,0,0,0)',
              isDark ? 'rgba(7, 11, 26, 0.75)' : 'rgba(248, 250, 252, 0.75)',
              isDark ? 'rgba(7, 11, 26, 0.98)' : 'rgba(248, 250, 252, 0.98)',
            ]}
            style={styles.dockScrim}
            pointerEvents="none"
          />
          <View
            style={[
              styles.dockPill,
              {
                backgroundColor: isDark ? 'rgba(15, 22, 49, 0.94)' : 'rgba(255, 255, 255, 0.94)',
                borderColor: colors.line,
              },
            ]}
          >
            {/* Sliding Active Pill Background Indicator */}
            <Animated.View
              style={[
                styles.dockActiveIndicator,
                {
                  backgroundColor: isDark ? '#EEF2FF' : '#0A1230',
                  transform: [
                    {
                      translateX: tabAnim.interpolate({
                        inputRange: [0, 1],
                        outputRange: [0, 121],
                      }),
                    },
                  ],
                },
              ]}
            />

            {/* Drive Tab Pill */}
            <TouchableOpacity
              onPress={() => {
                if (activeTab !== 'drive') {
                  setActiveTab('drive');
                  Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
                }
              }}
              activeOpacity={0.85}
              style={styles.dockTabBtn}
              accessibilityRole="tab"
              accessibilityState={{ selected: activeTab === 'drive' }}
              accessibilityLabel="Drive tab"
            >
              <View style={styles.dockTabContent}>
                <AppIcon
                  name="drive"
                  size={18}
                  color={
                    activeTab === 'drive'
                      ? isDark
                        ? '#0A1230'
                        : '#FFFFFF'
                      : isDark
                      ? 'rgba(255, 255, 255, 0.65)'
                      : 'rgba(10, 18, 48, 0.6)'
                  }
                  style={{ marginRight: 6 }}
                />
                <Text
                  style={[
                    styles.dockTabText,
                    {
                      color:
                        activeTab === 'drive'
                          ? isDark
                            ? '#0A1230'
                            : '#FFFFFF'
                          : isDark
                          ? 'rgba(255, 255, 255, 0.65)'
                          : 'rgba(10, 18, 48, 0.6)',
                    },
                  ]}
                >
                  Drive
                </Text>
              </View>
            </TouchableOpacity>

            {/* Music Tab Pill */}
            <TouchableOpacity
              onPress={() => {
                if (activeTab !== 'music') {
                  setActiveTab('music');
                  Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
                }
              }}
              activeOpacity={0.85}
              style={styles.dockTabBtn}
              accessibilityRole="tab"
              accessibilityState={{ selected: activeTab === 'music' }}
              accessibilityLabel="Music tab"
            >
              <View style={styles.dockTabContent}>
                <AppIcon
                  name="music"
                  size={18}
                  color={
                    activeTab === 'music'
                      ? isDark
                        ? '#0A1230'
                        : '#FFFFFF'
                      : isDark
                      ? 'rgba(255, 255, 255, 0.65)'
                      : 'rgba(10, 18, 48, 0.6)'
                  }
                  style={{ marginRight: 6 }}
                />
                <Text
                  style={[
                    styles.dockTabText,
                    {
                      color:
                        activeTab === 'music'
                          ? isDark
                            ? '#0A1230'
                            : '#FFFFFF'
                          : isDark
                          ? 'rgba(255, 255, 255, 0.65)'
                          : 'rgba(10, 18, 48, 0.6)',
                    },
                  ]}
                >
                  Music
                </Text>
              </View>
            </TouchableOpacity>
          </View>
        </View>
      )}

      {/* ── Status Bottom Sheet ─────────────────────────────────── */}
      <StatusSheet
        visible={statusSheetOpen}
        onClose={() => setStatusSheetOpen(false)}
        onReopen={() => setStatusSheetOpen(true)}
        partnerName={partner?.displayName || 'Partner'}
        partnerId={partnerSlice?.id}
        targets={rosterOthers}
        onSendVibe={handleSendDriverVibe}
        onSendMessage={handleSendCustomMessage}
      />

      {/* ── Destination Modal ───────────────────────────────────── */}
      <DestinationModal
        isOpen={destModalOpen}
        onClose={() => setDestModalOpen(false)}
        currentDestination={myDestination}
        userLocation={myLocation}
        onClear={() => void handleDestinationChange(null)}
        onSelect={(dest: any) => void handleDestinationChange(dest)}
      />

      {/* ── End Drive Confirmation Modal ────────────────────────── */}
      <Modal
        visible={endConfirmOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setEndConfirmOpen(false)}
      >
        <View style={styles.confirmBackdrop}>
          <View
            style={[
              styles.confirmCard,
              {
                backgroundColor: isDark ? colors.surface : colors.surface,
                borderColor: colors.line,
              },
            ]}
          >
            <Text style={[styles.confirmTitle, { color: colors.onBackground }]}>
              {isGroupDrive
                ? isHost
                  ? 'End this drive for everyone?'
                  : 'Leave this drive?'
                : 'End this drive for both of you?'}
            </Text>
            <Text style={[styles.confirmSubtitle, { color: colors.onSurfaceVariant }]}>
              {isGroupDrive
                ? isHost
                  ? 'Location sharing and synchronized music will stop for the whole group. Or leave and let the others continue.'
                  : 'You will stop sharing your location. The others keep driving.'
                : 'Location sharing and synchronized music will stop immediately.'}
              {driveEnd && driveEnd.remainingMs > 0
                ? ` If you keep driving, it ends by itself at ${clockLabel(driveEnd.endsAtMs)}.`
                : ''}
            </Text>

            <View style={styles.confirmActions}>
              {(!isGroupDrive || isHost) && (
                <AppButton
                  title={isGroupDrive ? 'End for everyone' : 'End drive'}
                  size="md"
                  variant="destructive"
                  fullWidth
                  loading={ending}
                  disabled={ending}
                  onPress={handleConfirmEndDrive}
                  accessibilityLabel={
                    isGroupDrive ? 'End drive for everyone' : 'End drive for both'
                  }
                  style={{ marginBottom: Spacing.sm }}
                />
              )}
              {isGroupDrive && rosterOthers.length > 0 && (
                <AppButton
                  title="Leave drive"
                  size="md"
                  variant={isHost ? 'secondary' : 'destructive'}
                  fullWidth
                  loading={ending}
                  disabled={ending}
                  onPress={handleLeaveDrive}
                  accessibilityLabel="Leave drive, others continue"
                  style={{ marginBottom: Spacing.sm }}
                />
              )}

              {(isHost || standInExtend) && driveEnd && driveEnd.remainingMs > 0 && (
                <AppButton
                  title="Extend or set an end time"
                  size="md"
                  variant="secondary"
                  fullWidth
                  disabled={ending}
                  onPress={() => {
                    setEndConfirmOpen(false);
                    setExtendOpen(true);
                  }}
                  accessibilityLabel="Extend the drive or set when it ends"
                  style={{ marginBottom: Spacing.sm }}
                />
              )}

              <AppButton
                title="Keep driving"
                size="md"
                variant="secondary"
                fullWidth
                disabled={ending}
                onPress={() => setEndConfirmOpen(false)}
                accessibilityLabel="Keep driving"
              />
            </View>
          </View>
        </View>
      </Modal>

      <SessionContinuationModal
        visible={extendOpen && !!driveEnd && driveEnd.remainingMs > 0}
        remainingMs={driveEnd?.remainingMs ?? 0}
        canExtend={driveEnd?.canExtend}
        isGroupDrive={isGroupDrive}
        isHost={isHost}
        canStandInExtend={standInExtend}
        hostName={hostName}
        onDecision={handleDriveDecision}
        onDismiss={() => setExtendOpen(false)}
      />

      {/* Notification Settings Modal */}
      <NotificationSettingsModal
        visible={notificationSettingsVisible}
        onClose={() => setNotificationSettingsVisible(false)}
      />

      {/* Route suggestion banner: one at a time, queued behind,
          never a stacked modal. Accept/decline is local-only. */}
      <RouteProposalModal
        visible={!!appState.routeProposal}
        proposal={appState.routeProposal}
        queuedCount={Math.max(0, appState.routeProposalQueue.length - 1)}
        onAccept={handleAcceptRouteProposal}
        onReject={handleRejectRouteProposal}
        onDismiss={handleDismissRouteProposal}
      />

      {/* Proposer tally: X of Y accepted. Informational only —
          no majority binds anyone's route. */}
      {outgoingProposal &&
      outgoingProposal.eligibleVoterIds.length > 0 &&
      !appState.routeProposal ? (
        <View
          style={[
            styles.tallyChip,
            {
              bottom: Math.max(insets.bottom + 96, 120),
              backgroundColor: isDark
                ? 'rgba(10, 18, 42, 0.96)'
                : 'rgba(255, 255, 255, 0.98)',
              borderColor: colors.divider,
            },
          ]}
          pointerEvents="box-none"
          accessibilityLabel={`Route suggestion tally: ${outgoingTally?.label}`}
        >
          <Text style={[styles.tallyText, { color: colors.onBackground }]}>
            {`Your route suggestion · ${outgoingTally?.label}`}
            {(outgoingTally?.declined ?? 0) > 0
              ? ` · ${outgoingTally?.declined} kept theirs`
              : ''}
          </Text>
          <TouchableOpacity
            onPress={() =>
              dispatch({ type: 'SET_OUTGOING_ROUTE_PROPOSAL', payload: null })
            }
            hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
            accessibilityRole="button"
            accessibilityLabel="Dismiss route suggestion tally"
          >
            <AppIcon name="close" size={14} color={colors.muted} />
          </TouchableOpacity>
        </View>
      ) : null}

      {/* Navigation Invite Modal (Partner started navigation on their device) */}
      <NavInviteModal
        // Starting is refused while viewing their route, and accepting
        // used the invite up: it waits until the view is closed.
        visible={!!appState.navInvite && !isNavigating && partnerMapMode !== 'theirs'}
        fromName={appState.navInvite?.fromName ?? null}
        canStart={activeSteps.length > 0}
        onAccept={handleAcceptNavInvite}
        onDecline={handleDeclineNavInvite}
      />

      {/* ── Prominent Attention-Grabbing Vibe Reaction Overlay ──── */}
      <VibeOverlay
        vibe={activeVibe}
        onFinished={() => setVibeQueue((q) => dequeueVibeOverlay(q))}
        isNavigating={isNavigating && !navMinimized}
        bottomOffset={
          shouldShowMusicVibeBar({
            activeTab,
            isKeyboardVisible,
            isNavigating,
            navMinimized,
          })
            ? musicVibeBarBottomOffset(insets.bottom) +
              DRIVER_VIBE_BAR_HEIGHT +
              8
            : null
        }
      />
    </SafeAreaView>
  );
}

/** Lifts the 33 to 35dp pills to a 44dp touch height. */
const PILL_SLOP = { top: 6, bottom: 6, left: 4, right: 4 };

const styles = StyleSheet.create({
  tallyChip: {
    position: 'absolute',
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 22,
    borderWidth: 1,
    zIndex: 890,
    maxWidth: '92%',
  },
  tallyText: {
    fontSize: 13,
    fontWeight: '700',
  },
  container: {
    flex: 1,
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 26,
    paddingVertical: 10,
    zIndex: 10,
  },
  livePartnerRow: {
    flexShrink: 1,
    marginRight: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  partnerLiveChip: {
    flexShrink: 1,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: BorderRadius.pill,
    borderWidth: 1,
  },
  mintDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: '#5CE0A8',
    marginRight: 6,
  },
  partnerLiveName: {
    flexShrink: 1,
  },
  partnerLiveText: {
    fontSize: 13,
    fontWeight: '600',
    letterSpacing: -0.1,
  },
  statusBubble: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 12,
  },
  statusBubbleText: {
    fontSize: 14,
  },
  driveCodeChip: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: BorderRadius.pill,
    borderWidth: 1,
    gap: 6,
  },
  driveCodeText: {
    fontSize: 14,
    fontWeight: '700',
    letterSpacing: 1.5,
  },
  copyIconText: {
    fontSize: 12,
  },
  topRightActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  elapsedTimerText: {
    fontSize: 14,
    fontWeight: '600',
    letterSpacing: 0,
  },
  closeBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
  },
  closeIconText: {
    fontSize: 14,
    fontWeight: '600',
  },
  content: {
    flex: 1,
    overflow: 'hidden',
  },
  driveScroll: {
    flex: 1,
  },
  driveScrollContent: {
    paddingBottom: 110,
  },
  liveStateContainer: {
    alignItems: 'center',
    paddingTop: Spacing.md,
    paddingHorizontal: 26,
  },
  liveMetricsHero: {
    alignItems: 'center',
    paddingTop: Spacing.sm,
    paddingHorizontal: 20,
    marginBottom: Spacing.xs,
  },
  partnerBox: {
    alignItems: 'stretch',
    paddingVertical: 14,
    paddingHorizontal: 20,
    borderRadius: BorderRadius.lg,
    borderWidth: 1,
    marginHorizontal: 20,
    marginBottom: Spacing.sm,
  },
  partnerLiveDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    marginRight: 8,
  },
  partnerBoxTitle: {
    fontSize: 15,
    fontWeight: '700',
    letterSpacing: -0.2,
    flex: 1,
  },
  waitingHeroBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    // PR #40: was pinned to the partner card's 132dp min-height,
    // leaving cavernous vertical padding around one row of text.
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: BorderRadius.lg,
    borderWidth: 1,
    marginHorizontal: 20,
    marginBottom: Spacing.xs,
  },
  waitingHeroLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
  },
  waitingPulseDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    marginRight: 10,
  },
  waitingHeroTitle: {
    fontSize: 15,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  waitingHeroSubtitle: {
    fontSize: 13,
    marginTop: 2,
  },
  sharePillBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: BorderRadius.pill,
    marginLeft: 8,
  },
  sharePillText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '700',
  },
  middleMapSection: {
    marginHorizontal: 20,
    marginTop: Spacing.xs,
    marginBottom: Spacing.sm,
  },
  driveMapBox: {
    width: '100%',
    height: '100%',
    borderRadius: BorderRadius.xl,
    overflow: 'hidden',
  },
  partnerRouteChip: {
    position: 'absolute',
    top: 14,
    left: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 20,
    borderWidth: 1,
    maxWidth: '72%',
    zIndex: 30,
    elevation: 8,
  },
  finalApproachChip: {
    position: 'absolute',
    top: 62,
    left: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 20,
    borderWidth: 1,
    maxWidth: '86%',
    zIndex: 30,
  },
  partnerRouteChipDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#2DD4A7',
  },
  partnerRouteChipText: {
    fontSize: 12,
    fontWeight: '700',
    flexShrink: 1,
  },
  testLocationChip: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 12,
    borderWidth: 1,
    marginTop: 8,
  },
  testLocationChipText: {
    fontSize: 11,
    fontWeight: '600',
  },
  statusPillRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginHorizontal: 26,
    marginBottom: Spacing.sm,
  },
  statusPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: 16,
    borderWidth: 1,
  },
  statusPillDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  statusPillText: {
    fontSize: 12,
    fontWeight: '600',
  },
  locPendingCard: {
    height: 220,
    borderRadius: BorderRadius.xl,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  locPendingOverlay: {
    position: 'absolute',
    top: 24,
    left: 24,
    right: 24,
    height: 'auto',
    paddingVertical: 16,
    zIndex: 5,
  },
  locPendingTitle: {
    fontSize: 16,
    fontWeight: '700',
    marginTop: 8,
  },
  locPendingSub: {
    fontSize: 13,
    textAlign: 'center',
    marginTop: 4,
  },
  routeCard: {
    marginHorizontal: 20,
    borderRadius: BorderRadius.xl,
    borderWidth: 1,
    padding: 16,
    marginBottom: Spacing.sm,
  },
  routeCardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  routeDestInfo: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
  },
  destBadge: {
    width: 36,
    height: 36,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  routeDestTitle: {
    fontSize: 17,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  routeMetricsText: {
    fontSize: 14,
    marginTop: 2,
  },
  changeDestBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: BorderRadius.pill,
    borderWidth: 1,
  },
  changeDestBtnText: {
    fontSize: 13,
    fontWeight: '600',
  },
  expandedStepsContainer: {
    marginTop: 12,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: '#94A3B8',
  },
  allDirectionsTitle: {
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 0.8,
    marginBottom: 8,
  },
  stepItemRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    paddingVertical: 6,
  },
  stepDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    marginTop: 5,
  },
  stepInstruction: {
    fontSize: 13,
    fontWeight: '600',
    lineHeight: 17,
  },
  stepDistance: {
    fontSize: 12,
    marginTop: 1,
  },
  routeActionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 14,
  },
  stepsToggleBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
  },
  stepsToggleText: {
    fontSize: 13,
    fontWeight: '600',
  },
  addDestPrompt: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: 20,
    padding: 16,
    borderRadius: BorderRadius.xl,
    borderWidth: 1,
    marginBottom: Spacing.sm,
  },
  addDestIconCircle: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  addDestTitle: {
    fontSize: 16,
    fontWeight: '700',
  },
  addDestSubtitle: {
    fontSize: 13,
    marginTop: 2,
  },
  driveVibeBarSpacing: {
    marginTop: 4,
    marginBottom: 12,
  },
  partnerRadar: {
    borderRadius: 999,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  partnerRadarRing: {
    position: 'absolute',
    borderWidth: 1,
  },
  partnerRadarNorth: {
    position: 'absolute',
    top: 2,
    fontSize: 8,
    fontWeight: '800',
  },
  partnerRadarMe: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  partnerRadarDot: {
    position: 'absolute',
    width: 22,
    height: 22,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 2,
    borderColor: '#5CE0A8',
  },
  partnerRadarDotText: {
    color: '#FFFFFF',
    fontSize: 10,
    fontWeight: '800',
  },
  twoPointsVisualBox: {
    alignItems: 'center',
    justifyContent: 'center',
    marginVertical: Spacing.md,
  },
  dualEtaContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    width: '100%',
    borderRadius: BorderRadius.sheet,
    padding: 18,
    borderWidth: 1,
    marginTop: Spacing.sm,
  },
  etaCol: {
    flex: 1,
    alignItems: 'center',
  },
  etaLabel: {
    fontSize: 12,
    fontWeight: '500',
    marginBottom: 4,
    textAlign: 'center',
  },
  etaTime: {
    fontSize: 24,
    fontWeight: '700',
    letterSpacing: -0.5,
  },
  etaDivider: {
    width: 1,
    height: 36,
    marginHorizontal: 12,
  },
  startNavButton: {
    marginTop: Spacing.md,
    paddingVertical: 14,
    paddingHorizontal: 28,
    borderRadius: BorderRadius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  startNavButtonText: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '600',
    letterSpacing: -0.2,
  },
  waitingStateContainer: {
    alignItems: 'center',
    paddingTop: Spacing.xl,
    paddingHorizontal: 26,
  },
  waitingVisualBox: {
    alignItems: 'center',
    justifyContent: 'center',
    marginVertical: Spacing.lg,
  },
  waitingTitle: {
    fontSize: 26,
    fontWeight: '700',
    letterSpacing: -0.5,
    marginBottom: 6,
    textAlign: 'center',
  },
  waitingSubtitle: {
    fontSize: 15,
    textAlign: 'center',
    marginBottom: Spacing.xl,
  },
  waitingActions: {
    width: '100%',
    alignItems: 'center',
    gap: 12,
  },
  shareCodeButton: {
    width: '100%',
    height: 56,
    borderRadius: BorderRadius.pill,
    alignItems: 'center',
    justifyContent: 'center',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.15,
    shadowRadius: 16,
    elevation: 3,
  },
  shareCodeButtonText: {
    color: '#FFFFFF',
    fontSize: 17,
    fontWeight: '600',
    letterSpacing: -0.2,
  },
  addDestChip: {
    paddingHorizontal: 20,
    paddingVertical: 12,
    borderRadius: BorderRadius.pill,
    borderWidth: 1,
  },
  addDestChipText: {
    fontSize: 15,
    fontWeight: '600',
  },
  musicContainer: {
    flex: 1,
  },
  dockContainer: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    alignItems: 'center',
    zIndex: 100,
  },
  dockScrim: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    height: 120,
  },
  dockPill: {
    flexDirection: 'row',
    alignItems: 'center',
    position: 'relative',
    width: 250,
    height: 52,
    borderRadius: BorderRadius.full,
    padding: 4,
    borderWidth: 1,
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.15,
    shadowRadius: 16,
    elevation: 6,
  },
  dockActiveIndicator: {
    position: 'absolute',
    top: 4,
    bottom: 4,
    left: 4,
    width: 121,
    borderRadius: BorderRadius.full,
    zIndex: 1,
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.12,
    shadowRadius: 4,
    elevation: 2,
  },
  dockTabBtn: {
    flex: 1,
    height: '100%',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 2,
    borderRadius: BorderRadius.full,
  },
  dockTabContent: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
  },
  dockTabText: {
    fontSize: 15,
    fontWeight: '600',
    letterSpacing: -0.2,
  },
  confirmBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.55)',
    justifyContent: 'flex-end',
    padding: 20,
    paddingBottom: 36,
  },
  confirmCard: {
    borderRadius: BorderRadius.sheet,
    padding: 24,
    borderWidth: 1,
  },
  confirmTitle: {
    fontSize: 20,
    fontWeight: '700',
    letterSpacing: -0.4,
    marginBottom: 8,
  },
  confirmSubtitle: {
    fontSize: 14,
    lineHeight: 20,
    marginBottom: 20,
  },
  confirmActions: {
    gap: 10,
  },
  endConfirmDestructiveBtn: {
    backgroundColor: '#EF4444',
    height: 52,
    borderRadius: BorderRadius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  endConfirmDestructiveText: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '600',
  },
  keepDrivingBtn: {
    height: 50,
    borderRadius: BorderRadius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  keepDrivingText: {
    fontSize: 15,
    fontWeight: '600',
  },
  tabContentWrap: {
    flex: 1,
  },
  musicLayer: {
    ...StyleSheet.absoluteFillObject,
    overflow: 'hidden',
    zIndex: 1,
  },
  hiddenTabContent: {
    opacity: 0,
    zIndex: -1,
    transform: [{ translateX: -99999 }],
  },
  fullscreenMapContainer: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 40,
    borderRadius: 0,
  },
  embeddedMapContainer: {
    borderRadius: 20,
    overflow: 'hidden',
    marginHorizontal: 26,
    marginBottom: Spacing.md,
  },
  fullscreenDriveMap: {
    width: '100%',
    height: '100%',
    borderRadius: 0,
  },
  navOverheadCard: {
    position: 'absolute',
    left: 16,
    right: 16,
    zIndex: 45,
    borderRadius: 20,
    padding: 14,
    borderWidth: 1,
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.16,
    shadowRadius: 12,
    elevation: 8,
  },
  navManeuverRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  navManeuverIconBadge: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  navInstructionText: {
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  navDistanceSub: {
    fontSize: 13,
    fontWeight: '500',
    marginTop: 2,
  },
  navActionCircleBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: 8,
  },
  navFloatingVibeBar: {
    position: 'absolute',
    left: 26,
    right: 26,
    zIndex: 50,
    elevation: 8,
    marginBottom: 0,
  },
  navMinimizedBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 12,
    borderRadius: 14,
    marginHorizontal: 26,
    marginBottom: 10,
  },
  navMinimizedBannerTitle: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '700',
  },
  navMinimizedBannerSub: {
    color: 'rgba(255,255,255,0.85)',
    fontSize: 12,
    marginTop: 1,
  },
  navOverheadCardGreen: {
    position: 'absolute',
    left: 16,
    right: 16,
    zIndex: 45,
    borderRadius: 20,
    paddingVertical: 14,
    paddingHorizontal: 16,
    backgroundColor: '#064E3B',
    borderWidth: 1,
    borderColor: '#047857',
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.25,
    shadowRadius: 12,
    elevation: 8,
  },
  navManeuverIconBadgeGreen: {
    width: 46,
    height: 46,
    borderRadius: 23,
    backgroundColor: 'rgba(255, 255, 255, 0.2)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  navInstructionTextGreen: {
    fontSize: 18,
    fontWeight: '800',
    color: '#FFFFFF',
    letterSpacing: -0.2,
  },
  navNextStepSubRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 3,
  },
  navNextStepSubLabel: {
    fontSize: 12,
    fontWeight: '700',
    color: '#A7F3D0',
  },
  navNextStepSubText: {
    fontSize: 12,
    fontWeight: '500',
    color: '#D1FAE5',
    flexShrink: 1,
  },
  navBottomBarGoogle: {
    position: 'absolute',
    left: 16,
    right: 16,
    zIndex: 60,
    borderRadius: 36,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderWidth: 1.5,
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.25,
    shadowRadius: 12,
    elevation: 12,
  },
  navExitCircleBtn: {
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  navEtaCenterWrap: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  navEtaRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  navDurationGreen: {
    fontSize: 22,
    fontWeight: '900',
    color: '#10B981',
    letterSpacing: -0.5,
  },
  navEcoIcon: {
    fontSize: 14,
    marginLeft: 3,
  },
  navDistanceEtaSub: {
    fontSize: 12,
    fontWeight: '600',
    marginTop: 1,
  },
  // ── PR #39 approved redesign ──
  sageWashBtn: {
    flex: 1,
    borderWidth: 1,
  },
  sageWashBtnDisabled: {
    opacity: 0.45,
  },
  partnerSlotMinHeight: {
    minHeight: 132,
  },
  partnerCardHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 44,
  },
  rosterChipsScroll: {
    marginHorizontal: 20,
    marginBottom: Spacing.sm,
  },
  rosterChipsRow: {
    flexDirection: 'row',
    gap: 8,
    paddingRight: 4,
  },
  rosterChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: BorderRadius.pill,
  },
  rosterChipAvatar: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rosterChipAvatarText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '800',
  },
  rosterChipName: {
    fontSize: 13,
    fontWeight: '700',
    letterSpacing: -0.1,
  },
  rosterChipSub: {
    fontSize: 11,
    marginTop: 1,
  },
  rosterDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  rosterCard: {
    paddingVertical: 14,
    paddingHorizontal: 16,
    borderRadius: BorderRadius.lg,
    borderWidth: 1,
    marginHorizontal: 20,
    marginBottom: Spacing.sm,
  },
  rosterCardTitle: {
    fontSize: 13,
    fontWeight: '700',
    letterSpacing: -0.1,
    marginBottom: 8,
  },
  rosterRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 7,
    paddingHorizontal: 8,
    borderRadius: BorderRadius.md,
  },
  rosterConsent: {
    fontSize: 11,
    lineHeight: 15,
    marginTop: 8,
  },
  hostCodeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 12,
  },
  hostCodeBtn: {
    borderWidth: 1,
    borderRadius: BorderRadius.pill,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  hostCodeBtnText: {
    fontSize: 12,
    fontWeight: '700',
  },
  partnerAvatar: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: '#F59E0B',
    alignItems: 'center',
    justifyContent: 'center',
  },
  partnerAvatarText: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '800',
  },
  partnerCardSubtitle: {
    fontSize: 12.5,
    fontWeight: '500',
    marginTop: 2,
  },
  partnerLiveWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    marginLeft: 10,
  },
  partnerLiveLabelText: {
    fontSize: 12,
    fontWeight: '700',
  },
  partnerCardBtnRow: {
    flexDirection: 'row',
    gap: 9,
    marginTop: 13,
  },
  partnerCardBtn: {
    flex: 1,
    minHeight: 46,
    borderRadius: BorderRadius.pill,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  partnerCardBtnText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '700',
  },
  miniPlayerCard: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: 20,
    marginBottom: Spacing.sm,
    paddingVertical: 10,
    paddingHorizontal: 12,
    borderRadius: BorderRadius.xl,
    borderWidth: 1,
  },
  miniPlayerMain: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 48,
  },
  miniPlayerArtwork: {
    width: 48,
    height: 48,
    borderRadius: 13,
  },
  miniPlayerArtworkFallback: {
    backgroundColor: '#39423B',
    alignItems: 'center',
    justifyContent: 'center',
  },
  miniPlayerTitle: {
    fontSize: 14.5,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  miniPlayerSub: {
    color: '#93A3C4',
    fontSize: 12,
    fontWeight: '500',
    marginTop: 1,
  },
  miniPlayerBtn: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  miniPlayerPlayBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: '#EEF2FF',
    alignItems: 'center',
    justifyContent: 'center',
  },
});
