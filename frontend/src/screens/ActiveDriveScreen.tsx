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
  AppState as RNAppState,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { LinearGradient } from 'expo-linear-gradient';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import * as Speech from 'expo-speech';
import * as Location from 'expo-location';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RootStackParamList } from '../navigation/RootNavigator';
import { Typography, Spacing, BorderRadius } from '../utils/tokens';
import { useTheme } from '../utils/theme';
import { useNotification } from '../context/NotificationContext';
import {
  useAppState,
  useAppDispatch,
  useChannel,
  broadcastDestinationSet,
  broadcastDestinationClear,
  broadcastSessionDecisionAcked,
  broadcastRouteProposal,
  broadcastRouteDecision,
  broadcastNavigationStarted,
  broadcastNavigationStopped,
  broadcastNavigationEnded,
  broadcastVibe,
  broadcastMessage,
  broadcastMusicPause,
  broadcastMusicResume,
  getClockOffsetMs,
} from '../context/AppContext';
import { supabase, authFetch } from '../services/supabaseClient';
import {
  clearActiveSession,
  saveJourneyIntent,
  getJourneyIntent,
  clearJourneyIntent,
} from '../services/sessionStorage';
import * as locationService from '../services/locationService';
import * as audioService from '../services/audioPlayerService';

import DestinationModal from '../components/DestinationModal';
import MusicTab, { prefetchTopHits } from '../components/MusicTab';
import DriveMap from '../components/DriveMap';
import { useMapStyle } from '../components/MapActionBar';
import VibeOverlay, { VibeItem } from '../components/VibeOverlay';
import StatusSheet from '../components/StatusSheet';
import SessionContinuationModal from '../components/SessionContinuationModal';
import RouteProposalModal from '../components/RouteProposalModal';
import NavInviteModal from '../components/NavInviteModal';
import NotificationSettingsModal from '../components/NotificationSettingsModal';
import AppIcon, { IconName } from '../components/AppIcon';
import AppButton from '../components/AppButton';
import { shareSessionInvite } from '../utils/shareUtils';
import {
  bucketDistanceMeters,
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
  resolveBackAction,
  theirsChipText,
} from '../utils/partnerRoute';
import { usePartnerRoute } from '../hooks/usePartnerRoute';

function formatNavDistance(meters: number): string {
  if (meters >= 1000) return `${(meters / 1000).toFixed(1)} km`;
  if (meters >= 100) return `${Math.round(meters / 10) * 10} m`;
  return `${Math.max(0, Math.round(meters))} m`;
}

function getManeuverIconName(type?: string, modifier?: string): IconName {
  const t = (type || '').toLowerCase();
  const m = (modifier || '').toLowerCase();
  if (t.includes('roundabout')) return 'roundabout';
  if (t.includes('uturn') || m.includes('uturn') || m === 'u turn') return 'u-turn';
  if (m.includes('sharp left') || m.includes('left') || t.includes('left')) return 'turn-left';
  if (m.includes('sharp right') || m.includes('right') || t.includes('right')) return 'turn-right';
  if (m.includes('slight left') || m.includes('keep left')) return 'keep-left';
  if (m.includes('slight right') || m.includes('keep right')) return 'keep-right';
  if (t.includes('arrive') || t.includes('destination')) return 'finish-flag';
  return 'go-straight';
}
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
 * "Last seen Xs ago" for a partner feed that has gone quiet. Renders
 * nothing while the feed is fresh (≤15s) — the honesty surface
 * appears exactly when the partner stops being live, and the frozen
 * distance next to it stops pretending otherwise. Self-ticking on a
 * 5s interval, isolated here so the label's clock never re-renders
 * the whole drive screen (same pattern as ElapsedClockText).
 */
function PartnerLastSeenText({
  lastFixAt,
  style,
}: {
  lastFixAt: number | null;
  style?: any;
}): React.ReactElement | null {
  const [, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((n) => n + 1), 5000);
    return () => clearInterval(id);
  }, []);
  if (lastFixAt == null) return null;
  const ageMs = Date.now() - lastFixAt;
  if (ageMs <= 15_000) return null;
  const ageSecs = Math.floor(ageMs / 1000);
  const label =
    ageSecs < 60
      ? `Last seen ${ageSecs}s ago`
      : `Last seen ${Math.floor(ageSecs / 60)}m ago`;
  return <Text style={style}>{label}</Text>;
}

/**
 * Partner radar: you at the centre, your partner as a glowing dot placed by
 * live bearing and log-scaled distance (rings ≈ 100 m / 1 km / 10 km+).
 * Log scale keeps the dot meaningful both across a car park and across a
 * city, where a linear scale would pin it to the centre or the edge.
 */
function PartnerRadar({
  bearingDegrees,
  distanceMeters,
  partnerInitial,
  isDark,
}: {
  bearingDegrees: number | null;
  distanceMeters: number | null;
  partnerInitial: string;
  isDark: boolean;
}): React.ReactElement {
  const size = 88;
  const maxR = size / 2 - 8;
  let dotPos: { x: number; y: number } | null = null;
  if (bearingDegrees != null && distanceMeters != null) {
    const frac = Math.min(
      1,
      Math.log10(Math.max(distanceMeters, 1) + 10) / Math.log10(20010)
    );
    const rad = (bearingDegrees * Math.PI) / 180;
    dotPos = {
      x: Math.sin(rad) * maxR * frac,
      y: -Math.cos(rad) * maxR * frac,
    };
  }
  const ringColor = isDark ? 'rgba(92, 224, 168, 0.25)' : 'rgba(15, 77, 56, 0.18)';
  return (
    <View
      style={[
        styles.partnerRadar,
        { width: size, height: size, borderColor: ringColor },
      ]}
    >
      <View
        style={[
          styles.partnerRadarRing,
          { width: size * 0.66, height: size * 0.66, borderRadius: size * 0.33, borderColor: ringColor },
        ]}
      />
      <View
        style={[
          styles.partnerRadarRing,
          { width: size * 0.36, height: size * 0.36, borderRadius: size * 0.18, borderColor: ringColor },
        ]}
      />
      <Text style={[styles.partnerRadarNorth, { color: isDark ? '#5CE0A8' : '#0F4D38' }]}>N</Text>
      <View style={[styles.partnerRadarMe, { backgroundColor: isDark ? '#FFFFFF' : '#0F172A' }]} />
      {dotPos && (
        <View
          style={[
            styles.partnerRadarDot,
            {
              left: size / 2 + dotPos.x - 11,
              top: size / 2 + dotPos.y - 11,
              backgroundColor: isDark ? '#0F4D38' : '#0B3D2C',
            },
          ]}
        >
          <Text style={styles.partnerRadarDotText}>{partnerInitial}</Text>
        </View>
      )}
    </View>
  );
}

export default function ActiveDriveScreen({ navigation, previewOverrides }: Props): React.ReactElement {
  const { colors, isDark, setMode, toggleTheme } = useTheme();
  const insets = useSafeAreaInsets();

  const appState = useAppState();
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
  const [activeVibe, setActiveVibe] = useState<VibeItem | null>(null);

  // ── Turn-by-turn navigation state ──────────────────────────────────────────
  // Real step tracking over the locked route (previously "Start Navigation" only
  // tilted the camera and showed step 0 of a constantly re-fetched route).
  const [navProgress, setNavProgress] = useState<RouteProgress | null>(null);
  const [navArrived, setNavArrived] = useState(false);
  const [navVoiceEnabled, setNavVoiceEnabled] = useState(true);
  const navSpokenStepRef = useRef<number>(-1);
  const navAnnouncedStepRef = useRef<number>(-1);
  const offRouteSamplesRef = useRef(0);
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
  const [partnerStatus, setPartnerStatus] = useState<{ emoji: string; text?: string } | null>(null);
  const statusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (statusTimerRef.current) clearTimeout(statusTimerRef.current);
      // Queued voice must not speak after leaving the drive (L6).
      Speech.stop();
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

  // Partner distance comes from AppContext's accuracy-aware smoothed
  // positions — the screen used to 3-sample-average it AGAIN (two
  // smoothers in series, audit redundancy #8). One smoother now.
  const rawDistance = appState.partner?.proximity?.distanceMeters ?? null;

  // Auto-switch to midnight dark theme ONCE when partner connects (Spec 3.6)
  const hasAutoSwitchedDarkRef = useRef(false);
  useEffect(() => {
    if (appState.partner?.isConnected && !hasAutoSwitchedDarkRef.current) {
      hasAutoSwitchedDarkRef.current = true;
      if (!isDark) {
        setMode('dark');
      }
    }
  }, [appState.partner?.isConnected, isDark, setMode]);

  // Watch for incoming partner vibes/status and show prominent reaction overlay & header pill
  useEffect(() => {
    if (appState.lastVibe) {
      setActiveVibe({
        id: appState.lastVibe.id || String(Date.now()),
        type: appState.lastVibe.type || (appState.lastVibe.message ? 'message' : 'vibe'),
        emoji: appState.lastVibe.emoji,
        message: appState.lastVibe.message,
        fromName: appState.lastVibe.fromName || (previewOverrides?.partnerName ?? appState.partner?.displayName ?? 'Partner'),
      });

      setPartnerStatus({
        emoji: appState.lastVibe.emoji || '✨',
      });
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});

      if (statusTimerRef.current) clearTimeout(statusTimerRef.current);
      statusTimerRef.current = setTimeout(() => {
        setPartnerStatus(null);
      }, 20000);
    }
  }, [appState.lastVibe, previewOverrides?.partnerName, appState.partner?.displayName]);

  // Ergonomic driver quick-vibe send handler. PR #34: returns
  // whether the broadcast was accepted so the vibes sheet can close
  // immediately and reopen + toast if the send actually failed.
  // The "You" overlay stays optimistic (it is the send
  // confirmation), but it no longer shows when there is no channel
  // to send on at all.
  const lastVibeSentAtRef = useRef(0);
  const handleSendDriverVibe = useCallback(
    async (emoji: string, _label: string): Promise<boolean> => {
      // Send-side cooldown: rapid-fire vibe taps used to broadcast —
      // and buzz/sound the partner's phone — once per tap. One vibe
      // per 2s is plenty for a human signal and immune to tap spam.
      // A tap inside the cooldown counts as accepted (a vibe just
      // went out; its overlay is the confirmation), so the sheet
      // still closes instead of erroring.
      const nowMs = Date.now();
      if (nowMs - lastVibeSentAtRef.current < 2000) return true;
      if (!channel) return false;
      lastVibeSentAtRef.current = nowMs;
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      // No sound on send — the vibe cue plays only on the receiving
      // device (AppContext vibe handlers). Haptics remain as send feedback.
      setActiveVibe({
        id: String(Date.now()),
        type: 'vibe',
        emoji,
        fromName: 'You',
      });
      try {
        const result = await broadcastVibe(channel, emoji, appState.user?.displayName || 'Driver', undefined, appState.user?.id);
        if (result !== 'ok') {
          // Let an immediate retry through instead of eating it in
          // the cooldown of a vibe that never landed.
          if (lastVibeSentAtRef.current === nowMs) lastVibeSentAtRef.current = 0;
          return false;
        }
        return true;
      } catch {
        if (lastVibeSentAtRef.current === nowMs) lastVibeSentAtRef.current = 0;
        return false;
      }
    },
    [channel, appState.user?.displayName, appState.user?.id]
  );

  // Custom text message send handler (same PR #34 contract).
  const handleSendCustomMessage = useCallback(
    async (message: string, emoji?: string): Promise<boolean> => {
      if (!channel) return false;
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      // No sound on send — receiver-only cue (see handleSendDriverVibe).
      setActiveVibe({
        id: String(Date.now()),
        type: 'message',
        emoji: emoji || '💬',
        message,
        fromName: 'You',
      });
      try {
        const result = await broadcastMessage(channel, message, appState.user?.displayName || 'Driver', emoji, appState.user?.id);
        return result === 'ok';
      } catch {
        return false;
      }
    },
    [channel, appState.user?.displayName, appState.user?.id]
  );

  // Quick Play/Pause control from the Drive Tab Live Audio Capsule
  const driveResumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (driveResumeTimerRef.current) {
        clearTimeout(driveResumeTimerRef.current);
        driveResumeTimerRef.current = null;
      }
    };
  }, []);
  const handleToggleDriveMusicPlayPause = useCallback(async () => {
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
        const nextSeq = (appState.music.eventSeq || 0) + 1;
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
        const nextSeq = (appState.music.eventSeq || 0) + 1;
        const pos = await audioService.getPosition();
        const eventId = `music-res-${Date.now()}`;
        const clockOffset = getClockOffsetMs();

        if (channel && appState.user && appState.partner?.isConnected) {
          const startAtServerMs = Date.now() + clockOffset + 600;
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
          driveResumeTimerRef.current = setTimeout(async () => {
            driveResumeTimerRef.current = null;
            const resumed = await audioService.resumeAudio();
            if (!resumed) {
              setActiveTab('music');
              return;
            }
            dispatch({ type: 'SET_PLAYING', payload: true });
          }, 600);
        } else {
          const resumed = await audioService.resumeAudio();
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

  // End drive confirmed handler
  const handleConfirmEndDrive = useCallback(async () => {
    if (endingRef.current) return;
    endingRef.current = true;
    setEnding(true);
    setEndConfirmOpen(false);
    // Nothing meet/nav-related outlives the drive (case #11):
    // in-flight route requests cancelled, queued voice stopped,
    // persisted journey intent dropped.
    cancelPendingRouteRequest();
    Speech.stop();
    void clearJourneyIntent();
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {});

    // Stop local tracking/audio and clear persisted session IMMEDIATELY (never behind
    // network I/O) so killing/reopening right after ending never recovers an ended drive
    // or leaves the background location foreground service running.
    const localCleanup = Promise.allSettled([
      // Awaited (audit F3): the background task must be dead before
      // we clear the session, or it can resurrect location rows
      // after the drive ends.
      locationService.stopLocationTracking(),
      clearActiveSession(),
      audioService.unloadAudio(),
    ]);

    // The partner gets the end decision FIRST (they should learn
    // immediately), then we leave. The send is ACKED with one retry.
    if (channel) {
      await broadcastSessionDecisionAcked(
        channel,
        'end_now',
        new Date().toISOString(),
        new Date().toISOString(),
        new Date().toISOString(),
        undefined,
        appState.user?.displayName || 'Driver',
        appState.user?.id
      ).catch(() => false);
    }

    const endingSessionId = appState.session?.id;
    await localCleanup;
    dispatch({ type: 'CLEAR_SESSION' });
    navigation.reset({
      index: 0,
      routes: [{ name: 'Home' }],
    });

    if (endingSessionId) {
      void authFetch(`/api/sessions/${endingSessionId}/end`, {
        method: 'PATCH',
      }).catch(() => {});
    }
  }, [channel, appState.session?.id, appState.user?.displayName, dispatch, navigation]);

  // ── One journey (PR #33, audit §4) ────────────────────────────────
  // Direct (my route to destination), meet (my route to/via partner)
  // or theirs (partner's route overlay) — derived once, consumed by
  // chip, map line, camera, HUD, voice and arrival alike.
  const { myLocation, myDestination, partner } = appState;
  const [myRoute, setMyRoute] = useState<RouteResult | null>(null);
  // Destination myRoute was fetched FOR. Numbers/geometry from a
  // route whose tag no longer matches are never presented as the
  // current journey (D4) — the UI says "Updating…" instead.
  const [myRouteDest, setMyRouteDest] = useState<{ lat: number; lng: number } | null>(null);
  const myRouteTagCurrent =
    !!myDestination && !!myRouteDest &&
    myRouteDest.lat === myDestination.lat && myRouteDest.lng === myDestination.lng;

  const selectedRouteOption = useMemo(() => {
    if (!myRoute?.alternatives || myRoute.alternatives.length === 0) return null;
    return (
      myRoute.alternatives.find((r) => r.id === selectedRouteId) ||
      myRoute.alternatives.find((r) => r.isPrimary) ||
      myRoute.alternatives[0]
    );
  }, [myRoute?.alternatives, selectedRouteId]);

  // Reset route selection whenever destination changes
  useEffect(() => {
    setSelectedRouteId(null);
  }, [myDestination?.lat, myDestination?.lng]);

  const lastRouteFetchRef = useRef<{ lat: number; lng: number; destLat: number; destLng: number } | null>(null);
  const forceRouteRefetchRef = useRef(true);
  const myRouteGenerationRef = useRef(0);
  const routeFetchInputsRef = useRef({ myLocation, myDestination });
  useEffect(() => {
    routeFetchInputsRef.current = { myLocation, myDestination };
  }, [myLocation, myDestination]);

  const fetchRouteNow = useCallback(() => {
    const loc = routeFetchInputsRef.current.myLocation;
    const dest = routeFetchInputsRef.current.myDestination;
    if (!loc || !dest) return;
    lastRouteFetchRef.current = {
      lat: loc.latitude,
      lng: loc.longitude,
      destLat: dest.lat,
      destLng: dest.lng,
    };
    forceRouteRefetchRef.current = false;
    const generation = ++myRouteGenerationRef.current;
    fetchDrivingRoute(
      loc,
      { latitude: dest.lat, longitude: dest.lng },
      { purpose: 'destination' }
    )
      .then((res) => {
        if (generation !== myRouteGenerationRef.current) return;
        if (res) {
          setMyRoute(res);
          setMyRouteDest({ lat: dest.lat, lng: dest.lng });
          const preferredId = consumePreferredRouteId();
          if (preferredId && res.alternatives?.some((r) => r.id === preferredId)) {
            setSelectedRouteId(preferredId);
          }
        }
      })
      .catch(() => {});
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
  const isConnected = previewOverrides?.forceConnected ?? (partner?.isConnected ?? false);
  const activePartnerName = previewOverrides?.partnerName ?? partner?.displayName ?? 'Partner';
  // Preview (VisualReview) has no real partner fix: synthesise a
  // live one from the fixture distance/bearing so meet is reachable
  // in previews instead of permanently gated (L9).
  const partnerLastFixAt = previewOverrides?.forceConnected
    ? nowTick
    : appState.partnerLastFixAt;
  const freshness = partnerFreshness(partnerLastFixAt, nowTick);
  const partnerStale = freshness === 'stale' || freshness === 'paused';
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
    partnerLastFixAt != null && nowTick - partnerLastFixAt > 15_000
      ? `last seen ${
          nowTick - partnerLastFixAt < 60_000
            ? `${Math.floor((nowTick - partnerLastFixAt) / 1000)}s ago`
            : `${Math.floor((nowTick - partnerLastFixAt) / 60_000)}m ago`
        }`
      : null;

  const effectiveDistance = previewOverrides?.distanceMeters ?? rawDistance;
  const effectiveBearing = previewOverrides?.bearingDegrees ?? partner?.proximity?.bearingDegrees ?? null;
  const effectiveElapsedSeconds = previewOverrides?.elapsedSeconds ?? 0;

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
  const meet = usePartnerRoute({
    mode: 'meet',
    active: partnerMapMode === 'meet',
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
    active: partnerMapMode === 'theirs',
    enabled: partnerFetchEnabled,
    myLocation,
    partnerLocation: partnerMapLocation,
    partnerLastFixAt,
    partnerId: partner?.id ?? null,
    destination: myDestination,
    now: nowTick,
  });
  const showPartnerRoute = partnerMapMode === 'theirs';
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

  // Partner offline mid-meet/theirs (>2 min, or session partner gone):
  // exit the mode honestly instead of routing to a ghost (D3).
  const partnerOfflineNotifiedRef = useRef(false);
  const partnerModeEnteredAtRef = useRef(0);
  useEffect(() => {
    if (partnerMapMode !== 'none') partnerModeEnteredAtRef.current = Date.now();
  }, [partnerMapMode]);
  useEffect(() => {
    if (partnerMapMode === 'none') {
      partnerOfflineNotifiedRef.current = false;
      return;
    }
    // Grace after entry/restore: on process-death resume the partner
    // record may converge seconds after the mode is restored — that
    // must not instantly exit the restored journey (D14). A fix that
    // has genuinely aged past offline exits immediately.
    const partnerGone =
      freshness === 'offline' ||
      (!partner && Date.now() - partnerModeEnteredAtRef.current > 30_000);
    if (!previewOverrides && partnerGone) {
      if (!partnerOfflineNotifiedRef.current) {
        partnerOfflineNotifiedRef.current = true;
        notify({
          id: `partner-offline-${Date.now()}`,
          type: 'route',
          priority: 'normal',
          title: `${activePartnerName} went offline`,
          message: 'Meet mode ended — their location stopped updating.',
          duration: 5000,
        });
      }
      setPartnerMapMode('none');
    }
  }, [partnerMapMode, freshness, partner, previewOverrides, activePartnerName, notify, nowTick]);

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
  const navStartGuardRef = useRef(false);
  const startNavigation = useCallback(() => {
    if (navStartGuardRef.current || isNavigating) return; // double-tap (L1)
    if (activeSteps.length === 0) return;
    navStartGuardRef.current = true;
    LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
    navSpokenStepRef.current = -1;
    navAnnouncedStepRef.current = -1;
    offRouteSamplesRef.current = 0;
    navArrivedRef.current = false;
    setNavArrived(false);
    setNavProgress(null);
    setIsNavigating(true);
    setNavMinimized(false);
    locationService.setNavigationMode(true);
    if (navVoiceEnabled) {
      const firstRealStep = activeSteps.find((s) => s.maneuver?.type !== 'depart') ?? activeSteps[0];
      if (firstRealStep?.maneuver?.instruction) {
        Speech.stop();
        Speech.speak(firstRealStep.maneuver.instruction, { language: 'en', rate: 1.0 });
      }
    }
    if (channel && partner?.isConnected && appState.user) {
      broadcastNavigationStarted(channel, appState.user.displayName || 'Driver', appState.user.id);
    }
  }, [activeSteps, isNavigating, navVoiceEnabled, channel, partner?.isConnected, appState.user]);

  const stopNavigation = useCallback(
    (reason: 'stopped' | 'arrived' = 'stopped') => {
      LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
      Speech.stop();
      locationService.setNavigationMode(false);
      navStartGuardRef.current = false;
      setIsNavigating(false);
      setNavMinimized(false);
      forceRouteRefetchRef.current = true;
      if (channel && partner?.isConnected && appState.user) {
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
    [channel, partner?.isConnected, appState.user, myDestination, journeyKind]
  );

  const handleAcceptNavInvite = useCallback(() => {
    dispatch({ type: 'SET_NAV_INVITE', payload: null });
    if (!isNavigating && activeSteps.length > 0) {
      startNavigation();
    }
  }, [dispatch, isNavigating, activeSteps.length, startNavigation]);

  const handleDeclineNavInvite = useCallback(() => {
    dispatch({ type: 'SET_NAV_INVITE', payload: null });
  }, [dispatch]);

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
      navSpokenStepRef.current = -1;
      navAnnouncedStepRef.current = -1;
      offRouteSamplesRef.current = 0;
      navArrivedRef.current = false;
      setNavArrived(false);
      setNavProgress(null);
      if (navVoiceEnabled) {
        Speech.stop();
        Speech.speak(
          myDestination
            ? 'Destination updated. Rerouting.'
            : partnerMapMode === 'meet'
              ? `Destination cleared. Guiding you to ${activePartnerName}.`
              : 'Destination cleared.',
          { language: 'en', rate: 1.0 }
        );
      }
    }
  }, [myDestination, isNavigating, partnerMapMode, stopNavigation, navVoiceEnabled, activePartnerName]);

  // Reset step tracking whenever the journey identity changes.
  useEffect(() => {
    navSpokenStepRef.current = -1;
    navAnnouncedStepRef.current = -1;
    offRouteSamplesRef.current = 0;
    setNavProgress(null);
  }, [selectedRouteId, journeyKind, myDestination?.lat, myDestination?.lng]);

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
      steps
    );
    setNavProgress(progress);

    const arrive = (spoken: string) => {
      navArrivedRef.current = true;
      setNavArrived(true);
      locationService.setNavigationMode(false);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      if (navVoiceEnabled) {
        Speech.stop();
        Speech.speak(spoken, { language: 'en', rate: 1.0 });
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
      if (progress.remainingDistanceMeters <= 45 || straightLineToDest <= 45) {
        arrive('You have arrived at your destination');
        return;
      }
    }

    const stepIdx = progress.currentStepIndex;
    const step = steps[stepIdx];
    if (
      navVoiceEnabled &&
      step?.maneuver?.instruction &&
      progress.distanceToNextManeuverMeters != null &&
      progress.distanceToNextManeuverMeters <= 400 &&
      navAnnouncedStepRef.current !== stepIdx
    ) {
      navAnnouncedStepRef.current = stepIdx;
      navSpokenStepRef.current = stepIdx;
      const distText =
        progress.distanceToNextManeuverMeters >= 100
          ? `In ${Math.round(progress.distanceToNextManeuverMeters / 10) * 10} metres, `
          : '';
      Speech.speak(`${distText}${step.maneuver.instruction}`, { language: 'en', rate: 1.0 });
    }

    const gpsReliable = myLocation.accuracy == null || myLocation.accuracy <= 40;
    if (progress.crossTrackMeters > 50 && gpsReliable) {
      offRouteSamplesRef.current += 1;
    } else {
      offRouteSamplesRef.current = 0;
    }
    if (offRouteSamplesRef.current >= 3 && Date.now() - rerouteCooldownRef.current > 10000) {
      rerouteCooldownRef.current = Date.now();
      offRouteSamplesRef.current = 0;
      navAnnouncedStepRef.current = -1;
      navSpokenStepRef.current = -1;
      if (navVoiceEnabled) {
        Speech.speak('Rerouting', { language: 'en', rate: 1.0 });
      }
      if (journeyKind === 'meet') {
        meetRetry();
      } else {
        forceRouteRefetchRef.current = true;
        fetchRouteNow();
      }
    }
  }, [
    isNavigating, myLocation, journeyRoute, journeyUpdating, journeyKind,
    journeyOption, activeSteps, activeRouteGeometry, activeDistanceMeters,
    myDestination, metPartner, activePartnerName, navVoiceEnabled,
    fetchRouteNow, meetRetry, channel, appState.user,
  ]);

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
      navAnnouncedStepRef.current = -1;
      navSpokenStepRef.current = -1;
      setNavProgress(null);
      forceRouteRefetchRef.current = true;
    }
  }, [isNavigating, partnerMapMode, myDestination, stopNavigation]);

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

  const handleShowPartnerRoute = useCallback(() => {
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
  }, [partnerMapMode, exitPartnerMode, myDestination, partnerMapLocation, freshness, activePartnerName, notify]);

  const handleShowMeetRoute = useCallback(() => {
    if (partnerMapMode === 'meet') {
      exitPartnerMode();
      return;
    }
    const block = meetEntryBlock({
      partnerLocation: partnerMapLocation,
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
    partnerMapMode, exitPartnerMode, partnerMapLocation, myLocation,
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
      if (mode !== 'none') setPartnerMapMode(mode);
      if (intent.isNavigating) {
        navStartGuardRef.current = true;
        setIsNavigating(true);
        setNavMinimized(intent.navMinimized);
        locationService.setNavigationMode(true);
      }
    });
  }, [sessionId, previewOverrides]);
  useEffect(() => {
    if (!sessionId || previewOverrides || !intentLoaded) return;
    void saveJourneyIntent({
      version: 1,
      sessionId,
      mode: partnerMapMode,
      isNavigating,
      navMinimized,
      savedAt: Date.now(),
    });
  }, [sessionId, previewOverrides, intentLoaded, partnerMapMode, isNavigating, navMinimized]);

  // ── Map style (layers button cycles; pick persists) ──────────────
  const { activeMapStyle, activeMapStyleUrl, selectMapStyle, cycleMapStyle } = useMapStyle(isDark);

  const handleSelectRoute = useCallback((route: RouteOption) => {
    // Alternative selection is direct-journey UI (D16): while a
    // partner overlay is active it must not silently change the
    // blue line or broadcast a proposal mid-meet.
    if (partnerMapMode !== 'none') return;
    setSelectedRouteId(route.id);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});

    // If connected to a partner, broadcast this route change proposal so partner gets the prompt
    if (channel && partner?.isConnected) {
      const primaryRoute = myRoute?.alternatives?.find((r) => r.isPrimary) || myRoute?.alternatives?.[0];
      const deltaSec = primaryRoute ? route.durationSeconds - primaryRoute.durationSeconds : 0;
      const deltaMeters = primaryRoute ? route.distanceMeters - primaryRoute.distanceMeters : 0;

      broadcastRouteProposal(
        channel,
        {
          proposalId: `prop-${Date.now()}`,
          proposerUserId: appState.user?.id,
          proposerName: appState.user?.displayName || 'Driver',
          destinationName: myDestination?.name || 'Destination',
          routeId: route.id,
          routeTitle: route.title || route.summary,
          alternativeRouteSummary: route.title || route.summary,
          distanceMeters: route.distanceMeters,
          durationSeconds: route.durationSeconds,
          deltaDistanceMeters: deltaMeters,
          deltaDurationSeconds: deltaSec,
        },
        appState.session?.id
      );

      notify({
        id: `prop-sent-${Date.now()}`,
        type: 'route',
        priority: 'low',
        title: 'Route Selected',
        message: `Switched to ${route.title || route.summary}. Proposed to ${partner.displayName || 'partner'}.`,
        duration: 3000,
      });
    }
  }, [partnerMapMode, channel, partner?.isConnected, partner?.displayName, myRoute?.alternatives, appState.user, myDestination?.name, appState.session?.id, notify]);

  const handleAcceptRouteProposal = useCallback(async () => {
    const proposal = appState.routeProposal;
    if (!proposal) return;

    // Dismiss the popup IMMEDIATELY. It previously stayed on screen until
    // the backend answered the decision POST — on a cold backend that read
    // as a frozen app. The decision broadcast is fire-and-forget now.
    dispatch({ type: 'SET_ROUTE_PROPOSAL', payload: null });

    // Match the proposed route against OUR alternatives. Route ids are
    // corridor fingerprints computed from each device's own origin, so the
    // proposer's id often won't exist here — title/summary matching is the
    // reliable path, with the id as a fast path when it does match.
    const matchingRoute = myRoute?.alternatives?.find(
      (r) =>
        (proposal.routeId && r.id === proposal.routeId) ||
        (proposal.routeTitle && (r.title === proposal.routeTitle || r.summary === proposal.routeTitle)) ||
        r.title === proposal.alternativeRouteSummary ||
        r.summary === proposal.alternativeRouteSummary
    );

    if (matchingRoute) {
      setSelectedRouteId(matchingRoute.id);
      if (channel) {
        void broadcastRouteDecision(
          channel,
          proposal.id,
          'accepted',
          appState.user?.displayName || 'Partner',
          appState.user?.id || '',
          appState.session?.id,
          proposal.alternativeRouteSummary
        );
      }
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    } else {
      // Could not identify that route on this device (routes are computed
      // per origin). Keep our own route and tell the proposer honestly —
      // previously this path silently pretended to accept while the
      // selection fell back to the primary route.
      if (channel) {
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
      notify({
        id: `route-match-fail-${Date.now()}`,
        type: 'route',
        priority: 'normal',
        title: 'Route Not Matched',
        message: "That route isn't among your options, so you're staying on your current route.",
        duration: 5000,
      });
    }
  }, [appState.routeProposal, appState.user, appState.session?.id, channel, dispatch, myRoute?.alternatives, notify]);

  const handleRejectRouteProposal = useCallback(async () => {
    const proposal = appState.routeProposal;
    if (!proposal) return;

    // Dismiss first (see handleAcceptRouteProposal) — never wait on network.
    dispatch({ type: 'SET_ROUTE_PROPOSAL', payload: null });

    if (channel) {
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
  }, [appState.routeProposal, appState.user, appState.session?.id, channel, dispatch]);

  // Format elapsed time: mm:ss
  const elapsedFormatted = useMemo(() => {
    const mins = Math.floor(effectiveElapsedSeconds / 60);
    const secs = effectiveElapsedSeconds % 60;
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }, [effectiveElapsedSeconds]);

  // Natural language direction sentence
  const directionSentence = useMemo(() => {
    const partnerName = activePartnerName;
    const dist = effectiveDistance;
    const bearing = effectiveBearing;

    if (dist !== null && dist <= 50) {
      // One together definition (TOGETHER_METERS); bearing copy
      // below stays honest at every other distance (L7).
      return `You are together with ${partnerName}`;
    }
    if (bearing === null) {
      return `${partnerName} is connected`;
    }

    const norm = ((bearing % 360) + 360) % 360;
    let dir = 'ahead, north';
    if (norm >= 22.5 && norm < 67.5) dir = 'ahead, north-east';
    else if (norm >= 67.5 && norm < 112.5) dir = 'to your right, east';
    else if (norm >= 112.5 && norm < 157.5) dir = 'behind, south-east';
    else if (norm >= 157.5 && norm < 202.5) dir = 'behind, south';
    else if (norm >= 202.5 && norm < 247.5) dir = 'behind, south-west';
    else if (norm >= 247.5 && norm < 292.5) dir = 'to your left, west';
    else if (norm >= 292.5 && norm < 337.5) dir = 'ahead, north-west';

    if (dist !== null && dist > 5000) {
      return `${partnerName} is far, ${dir}. Messaging is still on.`;
    }
    return `${partnerName} is ${dir}`;
  }, [activePartnerName, effectiveDistance, effectiveBearing]);

  // Formatted distance display (hero 112pt). The value is BUCKETED
  // with the same steps as formatDistanceDisplay (nearest 5m under
  // 100m, nearest 10m under 1km, "together" under 25m): the hero
  // splits number/unit for its layout, but the anti-flicker contract
  // is identical — the digits can only change when the distance
  // genuinely crosses a bucket edge, not on every GPS fix. (The
  // distance itself is already computed from smoothed positions in
  // AppContext; this is the display half of that fix.)
  const { distNumber, distUnit } = useMemo(() => {
    if (effectiveDistance === null) return { distNumber: '--', distUnit: 'km' };
    if (effectiveDistance < 25) {
      return { distNumber: '<25', distUnit: 'm' };
    }
    const bucketed = bucketDistanceMeters(effectiveDistance);
    if (bucketed >= 1000) {
      return {
        distNumber: (bucketed / 1000).toFixed(1),
        distUnit: 'km',
      };
    }
    return {
      distNumber: String(bucketed),
      distUnit: 'm',
    };
  }, [effectiveDistance]);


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
                onPress={() => setStatusSheetOpen(true)}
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
                accessibilityLabel={`${activePartnerName} ${partnerStale ? 'last seen' : 'is live'}. Tap to open status and vibe menu.`}
              >
                <View style={styles.mintDot} />
                <Text style={[styles.partnerLiveText, { color: isDark ? '#5CE0A8' : '#0F4D38' }]}>
                  {activePartnerName} · {partnerStale ? 'last seen' : 'live'}
                </Text>
              </TouchableOpacity>

              {/* Temporary Status Pill (Coffee, Jamming, etc.) */}
              {partnerStatus && (
                <View style={[styles.statusBubble, { backgroundColor: colors.cobalt }]}>
                  <Text style={styles.statusBubbleText}>{partnerStatus.emoji}</Text>
                </View>
              )}
            </View>
          ) : (
            // Waiting drive code chip
            <TouchableOpacity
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
      <View style={styles.content}>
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
            (appState.connectionQuality !== 'live' || appState.gpsWeak) && (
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
                {appState.gpsWeak && (
                  <View
                    style={[
                      styles.statusPill,
                      { backgroundColor: colors.surface, borderColor: colors.line },
                    ]}
                  >
                    <AppIcon name="info" size={12} color={colors.onSurfaceVariant} />
                    <Text style={[styles.statusPillText, { color: colors.onSurface }]}>
                      GPS weak — position approximate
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
                : styles.embeddedMapContainer,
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
              partnerProximity={partner?.proximity}
              partnerName={activePartnerName}
              destination={myDestination}
              // One journey line: meet draws amber only (no competing
              // blue direct line, D1); theirs overlays dashed mint on
              // my direct route; geometry only from a current tag.
              routeGeometry={journeyKind === 'meet' ? null : activeRouteGeometry}
              alternativeRoutes={
                partnerMapMode === 'none' && myRouteTagCurrent
                  ? myRoute?.alternatives
                  : undefined
              }
              selectedRouteId={selectedRouteOption?.id}
              onSelectRoute={handleSelectRoute}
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
              partnerIsMeetStop={partnerMapMode === 'meet' && !!myDestination}
              partnerStale={partnerStale}
              onPartnerPress={handlePartnerPress}
              mapStyleUrl={activeMapStyleUrl}
              partnerSheetOpen={partnerSheetOpen}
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
                style={[
                  styles.navOverheadCardGreen,
                  {
                    top: Math.max(insets.top, 24) + 10,
                  },
                ]}
              >
                <View style={styles.navManeuverRow}>
                  <View style={styles.navManeuverIconBadgeGreen}>
                    <AppIcon
                      name={getManeuverIconName(
                        (navProgress ? activeSteps[navProgress.currentStepIndex] : activeSteps[0])?.maneuver?.type,
                        (navProgress ? activeSteps[navProgress.currentStepIndex] : activeSteps[0])?.maneuver?.modifier
                      )}
                      size={28}
                      color="#FFFFFF"
                    />
                  </View>
                  <View style={{ flex: 1, marginLeft: 14 }}>
                    <Text style={styles.navInstructionTextGreen} numberOfLines={2}>
                      {navArrived
                        ? journeyKind === 'meet' && !myDestination
                          ? `You have met ${activePartnerName}`
                          : 'You have arrived at your destination'
                        : journeyUpdating
                          ? 'Updating route…'
                          : (navProgress ? activeSteps[navProgress.currentStepIndex] : activeSteps[0])?.maneuver?.instruction ||
                            (navProgress ? activeSteps[navProgress.currentStepIndex] : activeSteps[0])?.name ||
                            'Proceed along route'}
                    </Text>
                    {!navArrived && navProgress?.distanceToNextManeuverMeters != null ? (
                      <Text style={styles.navNextStepSubText}>
                        {`in ${formatNavDistance(navProgress.distanceToNextManeuverMeters)}`}
                      </Text>
                    ) : null}
                    {activeSteps.length > 1 ? (
                      <View style={styles.navNextStepSubRow}>
                        <Text style={styles.navNextStepSubLabel}>Then</Text>
                        <AppIcon
                          name={getManeuverIconName(
                            activeSteps[(navProgress?.currentStepIndex ?? 0) + 1]?.maneuver?.type,
                            activeSteps[(navProgress?.currentStepIndex ?? 0) + 1]?.maneuver?.modifier
                          )}
                          size={14}
                          color="#A7F3D0"
                          style={{ marginHorizontal: 4 }}
                        />
                        <Text style={styles.navNextStepSubText} numberOfLines={1}>
                          {activeSteps[(navProgress?.currentStepIndex ?? 0) + 1]?.maneuver?.instruction ||
                            activeSteps[(navProgress?.currentStepIndex ?? 0) + 1]?.name ||
                            ''}
                        </Text>
                      </View>
                    ) : (
                      <Text style={styles.navNextStepSubText}>
                        {activeDistanceKm} km remaining
                      </Text>
                    )}
                  </View>
                  {/* Voice guidance toggle */}
                  <TouchableOpacity
                    onPress={() => {
                      if (navVoiceEnabled) Speech.stop();
                      setNavVoiceEnabled((v) => !v);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={navVoiceEnabled ? 'Mute voice guidance' : 'Unmute voice guidance'}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    style={{ marginLeft: 10 }}
                  >
                    <AppIcon name={navVoiceEnabled ? 'volume' : 'mute'} size={20} color={colors.onBackground} />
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
                        ? `${(navProgress.remainingDistanceMeters / 1000).toFixed(1)} km`
                        : `${activeDistanceKm} km`}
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
              contentContainerStyle={[styles.driveScrollContent, { paddingBottom: 160 }]}
              showsVerticalScrollIndicator={false}
            >
              {/* Partner Box — paired with the Destination Box below, the
                  two-box layout: where your partner is, and where you're
                  both heading. */}
              {isConnected ? (
                <TouchableOpacity
                  style={[styles.partnerBox, { backgroundColor: isDark ? colors.surface : colors.surface, borderColor: colors.line }]}
                  onPress={handlePartnerPress}
                  activeOpacity={0.85}
                  accessibilityRole="button"
                  accessibilityLabel={`${activePartnerName} ${partnerStale ? 'last seen' : 'is live'}. Tap for route options: navigate to them, or see their route.`}
                >
                  <View style={styles.partnerBoxHeader}>
                    <View
                      style={[
                        styles.partnerLiveDot,
                        { backgroundColor: partnerStale ? '#F59E0B' : '#22C55E' },
                      ]}
                    />
                    <Text style={[styles.partnerBoxTitle, { color: colors.onBackground }]} numberOfLines={1}>
                      {activePartnerName}
                    </Text>
                    <Text style={[styles.partnerBoxLiveLabel, { color: colors.onSurfaceVariant }]}>
                      {partnerStale ? 'PARTNER · LAST SEEN' : 'PARTNER · LIVE'}
                    </Text>
                  </View>
                  {/* Neutral info chip when the partner's OS flags their
                      fix as a mock/test location — informational only,
                      proximity keeps working exactly as before. */}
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
                  <View style={styles.partnerBoxBody}>
                    <View style={{ flex: 1 }}>
                      <View style={styles.heroDistanceRow}>
                        <Text style={[styles.heroDistanceNumber, { color: colors.ink }]}>
                          {distNumber}
                        </Text>
                        <Text style={[styles.heroDistanceUnit, { color: colors.ink }]}>
                          {distUnit}
                        </Text>
                      </View>
                      <Text style={[styles.directionSentence, { color: colors.muted }]}>
                        {directionSentence}
                      </Text>
                      {/* Stale-feed honesty (PR #22): when the
                          partner's fixes stop arriving, the distance
                          above freezes at its last value — this line
                          says so, and how long ago it was true. It
                          renders nothing while the feed is fresh. */}
                      <PartnerLastSeenText
                        lastFixAt={partnerLastFixAt}
                        style={[styles.lastSeenText, { color: colors.onSurfaceVariant }]}
                      />
                    </View>
                    <PartnerRadar
                      bearingDegrees={effectiveBearing}
                      distanceMeters={effectiveDistance}
                      partnerInitial={(activePartnerName?.trim()?.charAt(0) || 'P').toUpperCase()}
                      isDark={isDark}
                    />
                  </View>
                </TouchableOpacity>
              ) : (
                <View style={[styles.waitingHeroBanner, { backgroundColor: isDark ? colors.surface : colors.surface, borderColor: colors.line }]}>
                  <View style={styles.waitingHeroLeft}>
                    <View style={[styles.waitingPulseDot, { backgroundColor: colors.cobalt }]} />
                    <AppIcon name="partner" size={20} color={colors.cobalt} style={{ marginRight: 10 }} />
                    <View style={{ flex: 1 }}>
                      <Text style={[styles.waitingHeroTitle, { color: colors.onBackground }]}>
                        Waiting for partner to join
                      </Text>
                      <Text style={[styles.waitingHeroSubtitle, { color: colors.onSurfaceVariant }]}>
                        Drive code: {appState.session?.code || '------'}
                      </Text>
                    </View>
                  </View>
                  <TouchableOpacity
                    onPress={handleShareInvite}
                    style={[styles.sharePillBtn, { backgroundColor: colors.cobalt }]}
                    accessibilityRole="button"
                    accessibilityLabel="Share code"
                  >
                    <AppIcon name="share" size={16} color="#FFFFFF" style={{ marginRight: 6 }} />
                    <Text style={styles.sharePillText}>Share</Text>
                  </TouchableOpacity>
                </View>
              )}

              {/* If navigation is active but minimized, show Tap-to-Expand banner */}
              {isNavigating && navMinimized && (
                <TouchableOpacity
                  onPress={() => {
                    LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
                    setNavMinimized(false);
                  }}
                  style={[styles.navMinimizedBanner, { backgroundColor: colors.cobalt }]}
                  activeOpacity={0.85}
                  accessibilityRole="button"
                  accessibilityLabel="Tap to expand full-screen navigation"
                >
                  <AppIcon name="navigate" size={18} color="#FFFFFF" style={{ marginRight: 10 }} />
                  <View style={{ flex: 1 }}>
                    <Text style={styles.navMinimizedBannerTitle}>Navigation in progress</Text>
                    <Text style={styles.navMinimizedBannerSub} numberOfLines={1}>
                      {navArrived
                        ? journeyKind === 'meet' && !myDestination
                          ? `You have met ${activePartnerName} · Tap to expand`
                          : 'You have arrived · Tap to expand'
                        : `${activeSteps[navProgress?.currentStepIndex ?? 0]?.maneuver?.instruction || 'Follow route'}${
                            navProgress?.distanceToNextManeuverMeters != null
                              ? ` · in ${formatNavDistance(navProgress.distanceToNextManeuverMeters)}`
                              : ''
                          } · Tap to expand`}
                    </Text>
                  </View>
                </TouchableOpacity>
              )}

              {/* Destination & Directions Card */}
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
                        <Text style={[styles.routeMetricsText, { color: colors.onSurfaceVariant }]}>
                          {journeyUpdating
                            ? 'Updating route…'
                            : journeyRoute
                              ? `${activeDistanceKm} km${journeyKind === 'meet' ? ` via ${activePartnerName}` : ''}`
                              : 'Route unavailable'}
                        </Text>
                      </View>
                    </View>

                    <TouchableOpacity
                      onPress={() => setDestModalOpen(true)}
                      style={[styles.changeDestBtn, { borderColor: colors.line }]}
                      hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                      accessibilityRole="button"
                      accessibilityLabel="Change destination"
                    >
                      <AppIcon name="swap" size={13} color={colors.cobalt} style={{ marginRight: 5 }} />
                      <Text style={[styles.changeDestBtnText, { color: colors.cobalt }]}>Change</Text>
                    </TouchableOpacity>
                  </View>

                  {/* Multi-Route Alternatives Horizontal Selector (Matching Image 2) */}
                  {partnerMapMode === 'none' && myRouteTagCurrent && myRoute?.alternatives && myRoute.alternatives.length > 1 && (
                    <View style={styles.multiRouteSection}>
                      <Text style={[styles.multiRouteHeader, { color: colors.onSurfaceVariant }]}>
                        SELECT ROUTE
                      </Text>
                      <ScrollView
                        horizontal
                        showsHorizontalScrollIndicator={false}
                        contentContainerStyle={styles.multiRouteScroll}
                      >
                        {myRoute.alternatives.map((route, idx) => {
                          const isSelected = selectedRouteOption?.id === route.id;
                          const km = (route.distanceMeters / 1000).toFixed(1);
                          const labelTag =
                            idx === 0
                              ? 'Fastest route'
                              : route.title === 'No Tolls'
                              ? 'No Tolls'
                              : `Alt route ${idx}`;

                          return (
                            <TouchableOpacity
                              key={route.id}
                              onPress={() => handleSelectRoute(route)}
                              style={[
                                styles.multiRoutePill,
                                isSelected
                                  ? [styles.multiRoutePillActive, { backgroundColor: colors.cobalt, borderColor: colors.cobalt }]
                                  : [styles.multiRoutePillInactive, { backgroundColor: isDark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.04)', borderColor: colors.line }],
                              ]}
                              activeOpacity={0.8}
                              accessibilityRole="button"
                              accessibilityLabel={`Route ${idx + 1}: ${km} km`}
                            >
                              <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                                {isSelected && (
                                  <AppIcon name="confirm" size={13} color="#FFFFFF" style={{ marginRight: 4 }} />
                                )}
                                <Text style={[styles.multiRouteTime, { color: isSelected ? '#FFFFFF' : colors.onBackground }]}>
                                  {`${km} km`}
                                </Text>
                              </View>
                              <Text style={[styles.multiRouteSub, { color: isSelected ? 'rgba(255,255,255,0.85)' : colors.onSurfaceVariant }]}>
                                {`${labelTag} · ${km} km`}
                              </Text>
                            </TouchableOpacity>
                          );
                        })}
                      </ScrollView>
                    </View>
                  )}

                  {/* Upcoming Turn Preview */}
                  {activeSteps && activeSteps.length > 0 && (
                    <View style={[styles.nextTurnPreview, { backgroundColor: isDark ? 'rgba(77, 116, 255, 0.08)' : 'rgba(27, 70, 245, 0.05)' }]}>
                      <AppIcon name="navigate" size={18} color={colors.cobalt} style={{ marginRight: 8 }} />
                      <Text style={[styles.nextTurnText, { color: colors.onBackground }]} numberOfLines={2}>
                        {activeSteps[0].maneuver?.instruction || activeSteps[0].name || 'Proceed along route'}
                      </Text>
                    </View>
                  )}

                  {/* Start / Expand Navigation Button */}
                  <View style={styles.routeActionRow}>
                    <AppButton
                      title={
                        isNavigating
                          ? 'Expand Navigation'
                          : journeyKind === 'meet'
                            ? `Start Navigation via ${activePartnerName}`
                            : 'Start Navigation'
                      }
                      disabled={!isNavigating && activeSteps.length === 0}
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
                      accessibilityLabel="Start in-app road navigation"
                      style={{ flex: 1 }}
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
                      style={[styles.changeDestBtn, { borderColor: colors.line }]}
                      hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    >
                      <Text style={[styles.changeDestBtnText, { color: colors.cobalt }]}>Add destination</Text>
                    </TouchableOpacity>
                  </View>
                  {activeSteps.length > 0 && (
                    <View style={[styles.nextTurnPreview, { backgroundColor: 'rgba(245, 158, 11, 0.1)' }]}>
                      <AppIcon name="navigate" size={18} color="#F59E0B" style={{ marginRight: 8 }} />
                      <Text style={[styles.nextTurnText, { color: colors.onBackground }]} numberOfLines={2}>
                        {activeSteps[0].maneuver?.instruction || activeSteps[0].name || 'Proceed along route'}
                      </Text>
                    </View>
                  )}
                  <View style={styles.routeActionRow}>
                    <AppButton
                      title={
                        isNavigating
                          ? 'Expand Navigation'
                          : `Start Navigation to ${activePartnerName}`
                      }
                      disabled={!isNavigating && activeSteps.length === 0}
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
                      style={{ flex: 1 }}
                    />
                  </View>
                </View>
              ) : (
                <TouchableOpacity
                  onPress={() => setDestModalOpen(true)}
                  style={[styles.addDestPrompt, { backgroundColor: isDark ? colors.surface : colors.surface, borderColor: colors.line }]}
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

              {/* Floating Live Audio Capsule on Drive Tab */}
              {appState.music.currentSong && (
                <TouchableOpacity
                  onPress={() => setActiveTab('music')}
                  activeOpacity={0.88}
                  style={[
                    styles.driveMusicCapsule,
                    {
                      backgroundColor: isDark ? 'rgba(15, 22, 49, 0.94)' : '#0A1230',
                      borderColor: isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(10, 18, 48, 0.12)',
                    },
                  ]}
                  accessibilityRole="button"
                  accessibilityLabel="Open music player"
                >
                  <View style={styles.driveMusicCapsuleLeft}>
                    <View
                      style={[
                        styles.driveMusicPulseDot,
                        { backgroundColor: appState.music.isPlaying ? '#5CE0A8' : '#60A5FA' },
                      ]}
                    />
                    <View style={{ flex: 1, marginRight: 10 }}>
                      <Text style={styles.driveMusicCapsuleTitle} numberOfLines={1}>
                        {appState.music.currentSong.title}
                      </Text>
                      <Text style={styles.driveMusicCapsuleSub} numberOfLines={1}>
                        {appState.music.currentSong.artist || 'Now playing'} · Tap for Music
                      </Text>
                    </View>
                  </View>
                  <TouchableOpacity
                    onPress={handleToggleDriveMusicPlayPause}
                    style={styles.driveMusicCapsuleBtn}
                    activeOpacity={0.8}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    accessibilityRole="button"
                    accessibilityLabel={appState.music.isPlaying ? 'Pause music' : 'Play music'}
                  >
                    <AppIcon
                      name={appState.music.isPlaying ? 'pause' : 'play'}
                      size={16}
                      color="#0A1230"
                    />
                  </TouchableOpacity>
                </TouchableOpacity>
              )}

              {/* Standard Quick Vibes Bar (Bespoke Custom Vector Icon System) */}
              <View style={[styles.driverVibeBar, { backgroundColor: isDark ? 'rgba(15, 22, 49, 0.95)' : 'rgba(255, 255, 255, 0.95)', borderColor: colors.line }]}>
                <TouchableOpacity
                  onPress={() => handleSendDriverVibe('🎶', 'Jamming')}
                  style={styles.quickVibeBtn}
                  accessibilityRole="button"
                  accessibilityLabel="Send jamming vibe"
                >
                  <View style={[styles.quickVibeIconPill, { backgroundColor: isDark ? 'rgba(99, 102, 241, 0.18)' : 'rgba(27, 70, 245, 0.1)' }]}>
                    <AppIcon name="jamming" size={18} color={colors.cobalt} />
                  </View>
                  <Text style={[styles.quickVibeLabel, { color: colors.textPrimary }]}>Jam</Text>
                </TouchableOpacity>

                <TouchableOpacity
                  onPress={() => handleSendDriverVibe('⛽', 'Low fuel')}
                  style={styles.quickVibeBtn}
                  accessibilityRole="button"
                  accessibilityLabel="Send fuel vibe"
                >
                  <View style={[styles.quickVibeIconPill, { backgroundColor: isDark ? 'rgba(245, 158, 11, 0.16)' : 'rgba(245, 158, 11, 0.12)' }]}>
                    <AppIcon name="low-fuel" size={18} color="#F59E0B" />
                  </View>
                  <Text style={[styles.quickVibeLabel, { color: colors.textPrimary }]}>Fuel</Text>
                </TouchableOpacity>

                <TouchableOpacity
                  onPress={() => handleSendDriverVibe('🛑', 'Pit stop')}
                  style={styles.quickVibeBtn}
                  accessibilityRole="button"
                  accessibilityLabel="Send pit stop vibe"
                >
                  <View style={[styles.quickVibeIconPill, { backgroundColor: isDark ? 'rgba(239, 68, 68, 0.16)' : 'rgba(239, 68, 68, 0.1)' }]}>
                    <AppIcon name="pit-stop" size={18} color="#EF4444" />
                  </View>
                  <Text style={[styles.quickVibeLabel, { color: colors.textPrimary }]}>Stop</Text>
                </TouchableOpacity>

                <TouchableOpacity
                  onPress={() => handleSendDriverVibe('☕', 'Coffee')}
                  style={styles.quickVibeBtn}
                  accessibilityRole="button"
                  accessibilityLabel="Send coffee vibe"
                >
                  <View style={[styles.quickVibeIconPill, { backgroundColor: isDark ? 'rgba(16, 185, 129, 0.16)' : 'rgba(15, 77, 56, 0.1)' }]}>
                    <AppIcon name="coffee" size={18} color={isDark ? '#5CE0A8' : '#0F4D38'} />
                  </View>
                  <Text style={[styles.quickVibeLabel, { color: colors.textPrimary }]}>Coffee</Text>
                </TouchableOpacity>

                <TouchableOpacity
                  onPress={() => setStatusSheetOpen(true)}
                  style={[styles.quickVibeBtn, styles.quickVibeMoreBtn]}
                  accessibilityRole="button"
                  accessibilityLabel="More vibes"
                  hitSlop={{ top: 14, bottom: 14, left: 14, right: 14 }}
                >
                  <View style={[styles.quickVibeIconPill, { backgroundColor: isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(10, 18, 48, 0.06)' }]}>
                    <AppIcon name="more" size={18} color={colors.cobalt} />
                  </View>
                  <Text style={[styles.quickVibeLabel, { color: colors.cobalt }]}>More</Text>
                </TouchableOpacity>
              </View>
            </ScrollView>
          )}
        </View>

        {/* Music Tab: lazy-mounted on first visit, then kept mounted
            (persistent offscreen when on Drive tab, zero background audio
            interruption). It used to be mounted from drive start, so its
            ~2,100 lines re-rendered on every drive-screen render — a
            constant lag tax while looking at the map. */}
        <View
          pointerEvents={activeTab === 'music' ? 'auto' : 'none'}
          style={[
            styles.tabContentWrap,
            styles.musicContainer,
            activeTab !== 'music' && styles.hiddenTabContent,
          ]}
        >
          {hasVisitedMusicTab && <MusicTab />}
        </View>
      </View>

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
        onSendVibe={handleSendDriverVibe}
        onSendMessage={handleSendCustomMessage}
      />

      {/* ── Destination Modal ───────────────────────────────────── */}
      <DestinationModal
        isOpen={destModalOpen}
        onClose={() => setDestModalOpen(false)}
        currentDestination={myDestination}
        userLocation={myLocation}
        onClear={async () => {
          // Navigation consequence (stop direct / retarget meet)
          // runs in the one destination-change handler, identical
          // for local and partner clears (D4).
          dispatch({ type: 'SET_MY_DESTINATION', payload: null });
          setDestModalOpen(false);
          try {
            if (channel) {
              broadcastDestinationClear(channel, appState.user?.displayName || 'Driver', appState.user?.id || '');
            }
            if (appState.session?.id) {
              // Authoritative clear via backend: nulls name AND coordinates and
              // bumps destination_version. The old client-side update nulled only
              // the name, leaving stale coordinates paired with no destination.
              await authFetch(`/api/sessions/${appState.session.id}/destination`, {
                method: 'POST',
                body: JSON.stringify({ clear: true }),
              });
            }
          } catch (err) {
            console.warn('[ActiveDrive] destination clear warning:', err);
          }
        }}
        onSelect={async (dest: any) => {
          dispatch({ type: 'SET_MY_DESTINATION', payload: dest });
          setDestModalOpen(false);
          try {
            if (channel) {
              broadcastDestinationSet(channel, dest, appState.user?.displayName || 'Driver', appState.user?.id || '');
            }
            if (appState.session?.id) {
              // Authoritative save via backend (name + coordinates + version bump).
              // The old client-side update saved only the name, so the database
              // ended up with the new name paired with the previous destination's
              // coordinates.
              await authFetch(`/api/sessions/${appState.session.id}/destination`, {
                method: 'POST',
                body: JSON.stringify({
                  destinationName: dest.name,
                  destinationLat: dest.lat,
                  destinationLng: dest.lng,
                }),
              });
            }
          } catch (err) {
            console.warn('[ActiveDrive] destination update warning:', err);
          }
        }}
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
              End this drive for both of you?
            </Text>
            <Text style={[styles.confirmSubtitle, { color: colors.onSurfaceVariant }]}>
              Location sharing and synchronized music will stop immediately.
            </Text>

            <View style={styles.confirmActions}>
              <AppButton
                title="End drive"
                size="md"
                variant="destructive"
                fullWidth
                loading={ending}
                disabled={ending}
                onPress={handleConfirmEndDrive}
                accessibilityLabel="End drive for both"
                style={{ marginBottom: Spacing.sm }}
              />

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

      {/* Notification Settings Modal */}
      <NotificationSettingsModal
        visible={notificationSettingsVisible}
        onClose={() => setNotificationSettingsVisible(false)}
      />

      {/* Route Proposal Modal (Partner suggested an alternative route preference) */}
      <RouteProposalModal
        visible={!!appState.routeProposal}
        proposal={appState.routeProposal}
        onAccept={handleAcceptRouteProposal}
        onReject={handleRejectRouteProposal}
      />

      {/* Navigation Invite Modal (Partner started navigation on their device) */}
      <NavInviteModal
        visible={!!appState.navInvite && !isNavigating}
        fromName={appState.navInvite?.fromName ?? null}
        canStart={activeSteps.length > 0}
        onAccept={handleAcceptNavInvite}
        onDecline={handleDeclineNavInvite}
      />

      {/* ── Prominent Attention-Grabbing Vibe Reaction Overlay ──── */}
      <VibeOverlay
        vibe={activeVibe}
        onFinished={() => setActiveVibe(null)}
        isNavigating={isNavigating && !navMinimized}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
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
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  partnerLiveChip: {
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
    alignItems: 'center',
    paddingVertical: 14,
    paddingHorizontal: 20,
    borderRadius: BorderRadius.lg,
    borderWidth: 1,
    marginHorizontal: 20,
    marginBottom: Spacing.sm,
  },
  partnerBoxHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'stretch',
    marginBottom: 4,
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
  partnerBoxLiveLabel: {
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 1,
  },
  waitingHeroBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 14,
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
    height: 352,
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
  lastSeenText: {
    fontSize: 12,
    fontWeight: '600',
    marginTop: -4,
    marginBottom: Spacing.sm,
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
  nextTurnPreview: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 10,
    borderRadius: BorderRadius.md,
    marginTop: 12,
  },
  nextTurnText: {
    flex: 1,
    fontSize: 14,
    fontWeight: '600',
    lineHeight: 18,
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
  driverVibeBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-around',
    marginHorizontal: 20,
    paddingVertical: 8,
    paddingHorizontal: 6,
    borderRadius: BorderRadius.full,
    borderWidth: 1,
    marginTop: 4,
    marginBottom: 12,
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.08,
    shadowRadius: 10,
    elevation: 3,
  },
  quickVibeBtn: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  quickVibeEmoji: {
    fontSize: 22,
    lineHeight: 26,
  },
  quickVibeLabel: {
    fontSize: 11,
    fontWeight: '700',
    marginTop: 2,
  },
  quickVibeMoreBtn: {
    paddingHorizontal: 8,
  },
  heroDistanceRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
  },
  heroDistanceNumber: {
    fontSize: 104,
    fontWeight: '700',
    letterSpacing: -4,
    lineHeight: 108,
  },
  heroDistanceUnit: {
    fontSize: 28,
    fontWeight: '600',
    letterSpacing: -1,
    marginLeft: 4,
  },
  directionSentence: {
    fontSize: 17,
    fontWeight: '500',
    letterSpacing: -0.2,
    marginTop: 2,
    marginBottom: Spacing.sm,
  },
  partnerBoxBody: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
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
  hiddenTabContent: {
    position: 'absolute',
    top: -99999,
    left: -99999,
    opacity: 0,
    zIndex: -1,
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
    height: 260,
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
  multiRouteSection: {
    marginTop: 8,
    marginBottom: 10,
  },
  multiRouteHeader: {
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 1,
    marginBottom: 6,
  },
  multiRouteScroll: {
    flexDirection: 'row',
    gap: 8,
    paddingBottom: 2,
  },
  multiRoutePill: {
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderWidth: 1.5,
    minWidth: 90,
  },
  multiRoutePillActive: {},
  multiRoutePillInactive: {},
  multiRouteTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  multiRouteTime: {
    fontSize: 13,
    fontWeight: '800',
  },
  multiRouteSub: {
    fontSize: 10,
    fontWeight: '600',
    marginTop: 2,
  },
  quickVibeIconPill: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 3,
  },
  driveMusicCapsule: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginHorizontal: 20,
    marginBottom: 10,
    paddingVertical: 10,
    paddingHorizontal: 14,
    borderRadius: BorderRadius.pill,
    borderWidth: 1,
    shadowColor: '#0A122A',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.16,
    shadowRadius: 12,
    elevation: 4,
  },
  driveMusicCapsuleLeft: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
  },
  driveMusicPulseDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    marginRight: 10,
  },
  driveMusicCapsuleTitle: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  driveMusicCapsuleSub: {
    color: 'rgba(255, 255, 255, 0.72)',
    fontSize: 11,
    fontWeight: '500',
    marginTop: 1,
  },
  driveMusicCapsuleBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
  },
});
