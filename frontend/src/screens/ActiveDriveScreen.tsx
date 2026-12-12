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
import AsyncStorage from '@react-native-async-storage/async-storage';
import { supabase, authFetch } from '../services/supabaseClient';
import { clearActiveSession } from '../services/sessionStorage';
import * as locationService from '../services/locationService';
import * as audioService from '../services/audioPlayerService';

import DestinationModal from '../components/DestinationModal';
import MusicTab, { prefetchTopHits } from '../components/MusicTab';
import TwoPointsThreadVisual from '../components/TwoPointsThreadVisual';
import DriveMap from '../components/DriveMap';
import VibeOverlay, { VibeItem } from '../components/VibeOverlay';
import StatusSheet from '../components/StatusSheet';
import SessionContinuationModal from '../components/SessionContinuationModal';
import RouteProposalModal from '../components/RouteProposalModal';
import NavInviteModal from '../components/NavInviteModal';
import NotificationSettingsModal from '../components/NotificationSettingsModal';
import AppIcon, { IconName } from '../components/AppIcon';
import AppButton from '../components/AppButton';
import { shareSessionInvite } from '../utils/shareUtils';
import { bucketDistanceMeters } from '../utils/proximitySmoothing';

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

// Basemap style filter options (OpenFreeMap styles). The pick persists
// across drives; until the user picks one, the theme decides (dark map
// in dark theme, light "liberty" map otherwise).
const MAP_STYLE_OPTIONS = [
  { id: 'dark', label: 'Dark' },
  { id: 'liberty', label: 'Light' },
  { id: 'positron', label: 'Mono' },
  { id: 'bright', label: 'Bright' },
] as const;
const MAP_STYLE_STORAGE_KEY = 'pd.mapStyle.v1';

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

  // Prevent Android hardware Back from popping out of an active drive silently.
  // Child modals/sheets/MusicTab search focus register their own higher-priority
  // listeners that run before this screen-level handler when open.
  useEffect(() => {
    if (previewOverrides) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (endConfirmOpen) {
        if (!endingRef.current) setEndConfirmOpen(false);
        return true;
      }
      if (activeTab === 'music') {
        setActiveTab('drive');
        return true;
      }
      setEndConfirmOpen(true);
      return true;
    });
    return () => sub.remove();
  }, [previewOverrides, endConfirmOpen, activeTab]);
  const [copiedCodeToast, setCopiedCodeToast] = useState(false);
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

    // Fallback: if no GPS fix resolved within 2.5s, default to Pune region so map and OSRM routes render smoothly
    const fallbackTimer = setTimeout(() => {
      if (mounted && !myLocationRef.current) {
        dispatch({
          type: 'SET_MY_LOCATION',
          payload: { latitude: 18.5204, longitude: 73.8567 },
        });
      }
    }, 2500);

    return () => {
      mounted = false;
      clearTimeout(fallbackTimer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dispatch]);

  // Proximity smoothing (3-sample moving average)
  const [smoothedDistance, setSmoothedDistance] = useState<number | null>(null);
  const distanceHistoryRef = useRef<number[]>([]);

  // Temporary partner status display (20s dissolve)
  const [partnerStatus, setPartnerStatus] = useState<{ emoji: string; text?: string } | null>(null);
  const statusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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

  // Distance smoothing
  const rawDistance = appState.partner?.proximity?.distanceMeters ?? null;
  useEffect(() => {
    if (rawDistance !== null) {
      distanceHistoryRef.current.push(rawDistance);
      if (distanceHistoryRef.current.length > 3) distanceHistoryRef.current.shift();
      const avg = Math.round(
        distanceHistoryRef.current.reduce((a, b) => a + b, 0) / distanceHistoryRef.current.length
      );
      setSmoothedDistance(avg);
    } else {
      setSmoothedDistance(null);
    }
  }, [rawDistance]);

  // Auto-switch to midnight dark theme ONCE when partner connects (Spec 3.6)
  const hasAutoSwitchedDarkRef = useRef(false);
  useEffect(() => {
    if (appState.partner?.isConnected && !hasAutoSwitchedDarkRef.current) {
      hasAutoSwitchedDarkRef.current = true;
      if (!isDark) {
        setMode('dark');
      }
    }
  }, [appState.partner?.isConnected]);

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

  // Ergonomic driver quick-vibe send handler
  const lastVibeSentAtRef = useRef(0);
  const handleSendDriverVibe = useCallback(
    (emoji: string, label: string) => {
      // Send-side cooldown: rapid-fire vibe taps used to broadcast —
      // and buzz/sound the partner's phone — once per tap. One vibe
      // per 2s is plenty for a human signal and immune to tap spam.
      const nowMs = Date.now();
      if (nowMs - lastVibeSentAtRef.current < 2000) return;
      lastVibeSentAtRef.current = nowMs;
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      // No sound on send — the vibe cue plays only on the receiving
      // device (AppContext vibe handlers). Haptics remain as send feedback.
      if (channel) {
        broadcastVibe(channel, emoji, appState.user?.displayName || 'Driver', undefined, appState.user?.id);
      }
      setActiveVibe({
        id: String(Date.now()),
        type: 'vibe',
        emoji,
        fromName: 'You',
      });
    },
    [channel, appState.user?.displayName]
  );

  // Custom text message send handler
  const handleSendCustomMessage = useCallback(
    (message: string, emoji?: string) => {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      // No sound on send — receiver-only cue (see handleSendDriverVibe).
      if (channel) {
        broadcastMessage(channel, message, appState.user?.displayName || 'Driver', emoji, appState.user?.id);
      }
      setActiveVibe({
        id: String(Date.now()),
        type: 'message',
        emoji: emoji || '💬',
        message,
        fromName: 'You',
      });
    },
    [channel, appState.user?.displayName]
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
      setTimeout(() => setCopiedCodeToast(false), 2000);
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

  // Route calculation to destination
  const { myLocation, myDestination, partner } = appState;
  const [myRoute, setMyRoute] = useState<RouteResult | null>(null);

  const selectedRouteOption = useMemo(() => {
    if (!myRoute?.alternatives || myRoute.alternatives.length === 0) return null;
    return (
      myRoute.alternatives.find((r) => r.id === selectedRouteId) ||
      myRoute.alternatives.find((r) => r.isPrimary) ||
      myRoute.alternatives[0]
    );
  }, [myRoute?.alternatives, selectedRouteId]);

  const activeRouteGeometry = selectedRouteOption?.geometry ?? myRoute?.geometry ?? null;
  const activeDistanceMeters = selectedRouteOption?.distanceMeters ?? myRoute?.distanceMeters ?? 0;
  const activeSteps = selectedRouteOption?.steps ?? myRoute?.steps ?? [];
  const activeDistanceKm = (activeDistanceMeters / 1000).toFixed(1);

  // Reset route selection whenever destination changes
  useEffect(() => {
    setSelectedRouteId(null);
  }, [myDestination?.lat, myDestination?.lng]);

  // Route fetching is gated by real movement (>= 50m from the last fetch origin) and
  // paused while turn-by-turn navigation is locked onto a route. Previously this
  // effect fired a routing HTTP request on EVERY GPS tick, and each response replaced
  // the route object — churning the whole screen and resetting route selection.
  const lastRouteFetchRef = useRef<{ lat: number; lng: number; destLat: number; destLng: number } | null>(null);
  const forceRouteRefetchRef = useRef(true);

  // Stable fetchRouteNow: reads location/destination from a ref so its
  // identity never changes per GPS tick (previously every effect that
  // depended on it re-ran on every tick).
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
    fetchDrivingRoute(
      loc,
      { latitude: dest.lat, longitude: dest.lng },
      { purpose: 'destination' }
    )
      .then((res) => {
        if (res) {
          setMyRoute(res);
          // Apply a route the user picked on the destination screen, if it is
          // among the freshly fetched alternatives (ids are corridor fingerprints).
          const preferredId = consumePreferredRouteId();
          if (preferredId && res.alternatives?.some((r) => r.id === preferredId)) {
            setSelectedRouteId(preferredId);
          }
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!myLocation || !myDestination) return;
    if (isNavigating) return; // navigation owns rerouting (off-route detection below)
    const last = lastRouteFetchRef.current;
    const destChanged =
      !last || last.destLat !== myDestination.lat || last.destLng !== myDestination.lng;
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

  // ── Turn-by-turn controls ───────────────────────────────────────────────────
  const startNavigation = useCallback(() => {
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
    // Offer the partner to start navigation on their device too.
    if (channel && partner?.isConnected && appState.user) {
      broadcastNavigationStarted(channel, appState.user.displayName || 'Driver', appState.user.id);
    }
  }, [activeSteps, navVoiceEnabled, channel, partner?.isConnected, appState.user]);

  const stopNavigation = useCallback(() => {
    LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
    Speech.stop();
    locationService.setNavigationMode(false);
    setIsNavigating(false);
    setNavMinimized(false);
    forceRouteRefetchRef.current = true;
    if (channel && partner?.isConnected && appState.user) {
      broadcastNavigationStopped(channel, appState.user.displayName || 'Driver', appState.user.id);
      // navigation_ended is the partner-facing "Navigation Ended"
      // notification (navigation_stopped only clears their invite).
      // This callback is invoked ONLY from genuine user stop points
      // (the nav ✕ control, destination clear while navigating) —
      // internal resets set state directly and never emit it.
      broadcastNavigationEnded(
        channel,
        'stopped',
        appState.user.displayName || 'Driver',
        appState.user.id,
        myDestination?.name
      );
    }
  }, [channel, partner?.isConnected, appState.user, myDestination?.name]);

  // Partner started navigation on their device — the invite prompt's actions.
  const handleAcceptNavInvite = useCallback(() => {
    dispatch({ type: 'SET_NAV_INVITE', payload: null });
    if (!isNavigating && myDestination && activeSteps.length > 0) {
      startNavigation();
    }
  }, [dispatch, isNavigating, myDestination, activeSteps.length, startNavigation]);

  const handleDeclineNavInvite = useCallback(() => {
    dispatch({ type: 'SET_NAV_INVITE', payload: null });
  }, [dispatch]);

  // Reset step tracking whenever the route or destination changes mid-navigation.
  useEffect(() => {
    navSpokenStepRef.current = -1;
    navAnnouncedStepRef.current = -1;
    offRouteSamplesRef.current = 0;
    setNavProgress(null);
  }, [selectedRouteId, myDestination?.lat, myDestination?.lng]);

  // Live navigation progress: step advancement, distance-to-turn, voice prompts,
  // arrival detection and off-route rerouting — all from the locked route, with no
  // per-tick route refetching.
  useEffect(() => {
    if (!isNavigating || navArrivedRef.current) return;
    if (!myLocation || !selectedRouteOption) return;
    const steps = selectedRouteOption.steps ?? activeSteps;
    if (!steps || steps.length === 0) return;

    const progress = getRouteProgress(
      myLocation,
      selectedRouteOption.geometry,
      selectedRouteOption.distanceMeters,
      selectedRouteOption.durationSeconds,
      steps
    );
    setNavProgress(progress);

    // Arrival: within 45m of the destination (along-route remainder or straight-line)
    const straightLineToDest = myDestination
      ? getDistanceMeters(myLocation, { latitude: myDestination.lat, longitude: myDestination.lng })
      : Infinity;
    if (progress.remainingDistanceMeters <= 45 || straightLineToDest <= 45) {
      navArrivedRef.current = true;
      setNavArrived(true);
      locationService.setNavigationMode(false);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      if (navVoiceEnabled) {
        Speech.stop();
        Speech.speak('You have arrived at your destination', { language: 'en', rate: 1.0 });
      }
      // Tell the partner navigation ended by arrival. navArrivedRef
      // (reset only by startNavigation) guarantees this fires exactly
      // once per navigation session.
      if (channel && appState.user) {
        broadcastNavigationEnded(
          channel,
          'arrived',
          appState.user.displayName || 'Driver',
          appState.user.id,
          myDestination?.name
        );
      }
      return;
    }

    // Voice: announce the upcoming maneuver once, when within 400m of it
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

    // Off-route: >50m cross-track for 3 consecutive reliable GPS samples → reroute once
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
      forceRouteRefetchRef.current = true;
      fetchRouteNow();
    }
  }, [isNavigating, myLocation, selectedRouteOption, activeSteps, myDestination, navVoiceEnabled, fetchRouteNow, channel, appState.user]);

  const isConnected = previewOverrides?.forceConnected ?? (partner?.isConnected ?? false);
  const activePartnerName = previewOverrides?.partnerName ?? partner?.displayName ?? 'Partner';

  // Memoised partner marker position: this used to be a fresh inline
  // object on every render, which defeated DriveMap's memo() entirely —
  // the whole map subtree re-rendered on every state tick of this
  // screen. Identity now changes only when the partner's location or
  // freshness actually changes.
  const partnerMapLocation = React.useMemo(
    () =>
      partner?.location && partner.lastSeen && Date.now() - partner.lastSeen < 120_000
        ? partner.location
        : null,
    [partner?.location, partner?.lastSeen]
  );
  // Partner freshness (PR #22): partnerLastFixAt mirrors the newest
  // partner fix (live broadcast or heartbeat poll). Past 15s without
  // one the feed is stale — the card says when the last fix arrived
  // and the puck dims — instead of the partner looking perfectly
  // live until the 2-minute hide above removes the marker silently.
  // Age is measured on the partner's fix timestamps only; my own
  // connection state never enters this number.
  const partnerLastFixAt = appState.partnerLastFixAt;
  const partnerStale =
    partnerLastFixAt != null && Date.now() - partnerLastFixAt > 15_000;
  const effectiveDistance = previewOverrides?.distanceMeters ?? smoothedDistance;
  const effectiveBearing = previewOverrides?.bearingDegrees ?? partner?.proximity?.bearingDegrees ?? null;
  const effectiveElapsedSeconds = previewOverrides?.elapsedSeconds ?? 0;
  const effectiveDestinationName = previewOverrides?.destinationName ?? myDestination?.name ?? null;
  const effectiveMyEtaMinutes = previewOverrides?.myEtaMinutes ?? (myRoute ? Math.max(1, Math.round(myRoute.durationSeconds / 60)) : null);
  // Partner ETA is not computed from a partner route anywhere yet — the previous
  // code silently reused MY route's duration, so the partner's ETA always equalled
  // mine. Show nothing rather than a wrong number until a partner route exists.
  const effectivePartnerEtaMinutes = previewOverrides?.partnerEtaMinutes ?? null;

  // ── Partner map modes (tap the partner puck or partner card) ─────
  // 'theirs' — the partner's own route to the shared destination
  // (dashed mint, PR #19). 'meet' — MY route to the partner: via them
  // to the destination when one is set (they become an added stop,
  // solid amber), straight to them when none is. The two are mutually
  // exclusive views over one piece of state; tapping the partner opens
  // the action bar that picks between them.
  type PartnerMapMode = 'none' | 'theirs' | 'meet';
  const [partnerMapMode, setPartnerMapMode] = useState<PartnerMapMode>('none');
  const [partnerBarOpen, setPartnerBarOpen] = useState(false);
  const showPartnerRoute = partnerMapMode === 'theirs';
  const [partnerRoute, setPartnerRoute] = useState<RouteResult | null>(null);
  const [partnerRouteLoading, setPartnerRouteLoading] = useState(false);
  const [partnerRouteError, setPartnerRouteError] = useState(false);
  // What the cached partner route was fetched FOR (origin + destination),
  // so the effect below can distinguish "partner barely moved" from a
  // genuinely new journey instead of refetching per GPS tick.
  const partnerRouteFetchRef = useRef<{
    lat: number;
    lng: number;
    destLat: number;
    destLng: number;
    key: string;
  } | null>(null);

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
    setPartnerBarOpen((v) => !v);
  }, [partnerMapLocation, activePartnerName, notify]);

  const handleShowPartnerRoute = useCallback(() => {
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
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    setPartnerBarOpen(false);
    setPartnerMapMode('theirs');
  }, [myDestination, activePartnerName, notify]);

  const handleShowMeetRoute = useCallback(() => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    setPartnerBarOpen(false);
    setPartnerMapMode('meet');
  }, []);

  useEffect(() => {
    if (!showPartnerRoute || !myDestination || !partnerMapLocation || !isConnected) {
      setPartnerRoute(null);
      setPartnerRouteError(false);
      setPartnerRouteLoading(false);
      partnerRouteFetchRef.current = null;
      return;
    }
    const pLoc = partnerMapLocation;
    const dest = myDestination;
    const last = partnerRouteFetchRef.current;
    const destChanged = !last || last.destLat !== dest.lat || last.destLng !== dest.lng;
    // Cache key: partner position rounded to ~100m plus the destination.
    // Inside that cell the fetched route is still honest; beyond it we
    // refetch only once the partner has moved >150m from the fetched
    // origin, so the dashed line tracks their drive without a routing
    // request on every GPS tick.
    const cacheKey = `${pLoc.latitude.toFixed(3)},${pLoc.longitude.toFixed(3)}`;
    if (
      last &&
      !destChanged &&
      last.key === cacheKey &&
      !hasMovedMaterially(
        { latitude: last.lat, longitude: last.lng },
        { latitude: pLoc.latitude, longitude: pLoc.longitude },
        150
      )
    ) {
      return;
    }
    partnerRouteFetchRef.current = {
      lat: pLoc.latitude,
      lng: pLoc.longitude,
      destLat: dest.lat,
      destLng: dest.lng,
      key: cacheKey,
    };
    setPartnerRouteError(false);
    setPartnerRouteLoading(true);
    fetchDrivingRoute(
      { latitude: pLoc.latitude, longitude: pLoc.longitude },
      { latitude: dest.lat, longitude: dest.lng },
      // Partner's origin rounded + single-provider inside routingService (F2).
      { purpose: 'partner', partnerPoint: 'origin' }
    )
      .then((res) => {
        if (res) {
          setPartnerRoute(res);
          setPartnerRouteError(false);
        } else {
          setPartnerRouteError(true);
        }
      })
      .catch(() => {
        setPartnerRouteError(true);
      })
      .finally(() => setPartnerRouteLoading(false));
  }, [showPartnerRoute, partnerMapLocation, myDestination, isConnected]);

  // ── Meet route (my route to the partner, via them when a
  // destination exists) ─────────────────────────────────────────────
  // The target is LIVE: the partner keeps moving, so the route is
  // refetched when either end has moved >100m from the fetched
  // geometry — but at most once per 10s, so two moving phones can't
  // turn this into a routing-request flood.
  const [meetRoute, setMeetRoute] = useState<RouteResult | null>(null);
  const [meetRouteLoading, setMeetRouteLoading] = useState(false);
  const meetRouteFetchRef = useRef<{
    myLat: number;
    myLng: number;
    partnerLat: number;
    partnerLng: number;
    destLat: number | null;
    destLng: number | null;
    fetchedAt: number;
  } | null>(null);

  useEffect(() => {
    if (partnerMapMode !== 'meet') return;
    const pLoc = partnerMapLocation;
    const me = myLocation;
    if (!pLoc || !me) return;
    const last = meetRouteFetchRef.current;
    const now = Date.now();
    const destChanged =
      (last?.destLat ?? null) !== (myDestination?.lat ?? null) ||
      (last?.destLng ?? null) !== (myDestination?.lng ?? null);
    if (last && !destChanged) {
      // Partner threshold widened to 150m: their sent position is
      // rounded to a ~110m grid (F2), so smaller moves usually
      // produce the identical request.
      const partnerMoved = hasMovedMaterially(
        { latitude: last.partnerLat, longitude: last.partnerLng },
        pLoc,
        150
      );
      const meMoved = hasMovedMaterially(
        { latitude: last.myLat, longitude: last.myLng },
        me,
        100
      );
      if (!partnerMoved && !meMoved) return;
      if (now - last.fetchedAt < 15_000) return; // live-target throttle (widened with F2 rounding)
    }
    meetRouteFetchRef.current = {
      myLat: me.latitude,
      myLng: me.longitude,
      partnerLat: pLoc.latitude,
      partnerLng: pLoc.longitude,
      destLat: myDestination?.lat ?? null,
      destLng: myDestination?.lng ?? null,
      fetchedAt: now,
    };
    setMeetRouteLoading(true);
    fetchDrivingRoute(
      { latitude: me.latitude, longitude: me.longitude },
      myDestination
        ? { latitude: myDestination.lat, longitude: myDestination.lng }
        : { latitude: pLoc.latitude, longitude: pLoc.longitude },
      myDestination
        ? {
            purpose: 'meet',
            via: { latitude: pLoc.latitude, longitude: pLoc.longitude },
            // Partner via-point rounded + single-provider (F2).
            partnerPoint: 'via' as const,
          }
        : // No shared destination: the partner IS the destination —
          // rounded + single-provider (F2).
          { purpose: 'meet', partnerPoint: 'destination' as const }
    )
      .then((res) => {
        if (res) setMeetRoute(res);
      })
      .catch(() => {})
      .finally(() => setMeetRouteLoading(false));
  }, [partnerMapMode, partnerMapLocation, myLocation, myDestination]);

  // Detour the stop costs versus my direct route, when both are known.
  const meetDetourSeconds =
    myDestination && meetRoute && myRoute
      ? Math.max(0, Math.round(meetRoute.durationSeconds - myRoute.durationSeconds))
      : null;

  // ── Map style filter ──────────────────────────────────────────────
  const [mapStyleId, setMapStyleId] = useState<string | null>(null);
  useEffect(() => {
    AsyncStorage.getItem(MAP_STYLE_STORAGE_KEY)
      .then((saved) => {
        if (saved && MAP_STYLE_OPTIONS.some((s) => s.id === saved)) {
          setMapStyleId(saved);
        }
      })
      .catch(() => {});
  }, []);
  const activeMapStyle =
    MAP_STYLE_OPTIONS.find((s) => s.id === (mapStyleId ?? (isDark ? 'dark' : 'liberty'))) ??
    MAP_STYLE_OPTIONS[0];
  const activeMapStyleUrl = `https://tiles.openfreemap.org/styles/${activeMapStyle.id}`;
  const cycleMapStyle = useCallback(() => {
    const currentId = mapStyleId ?? (isDark ? 'dark' : 'liberty');
    const idx = MAP_STYLE_OPTIONS.findIndex((s) => s.id === currentId);
    const next = MAP_STYLE_OPTIONS[(idx + 1) % MAP_STYLE_OPTIONS.length];
    setMapStyleId(next.id);
    AsyncStorage.setItem(MAP_STYLE_STORAGE_KEY, next.id).catch(() => {});
    Haptics.selectionAsync().catch(() => {});
  }, [mapStyleId, isDark]);

  const handleSelectRoute = useCallback((route: RouteOption) => {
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
  }, [channel, partner?.isConnected, partner?.displayName, myRoute?.alternatives, appState.user, myDestination?.name, appState.session?.id, notify]);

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

    if (dist !== null && dist < 150) {
      return `${partnerName} is right behind you`;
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

  const isTogether = effectiveDistance !== null && effectiveDistance < 150;
  const isFarApart = effectiveDistance !== null && effectiveDistance > 5000;
  const isSignalLost = isConnected && !partner?.lastSeen && !previewOverrides?.forceConnected;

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
                accessibilityLabel={`${activePartnerName} is live. Tap to open status and vibe menu.`}
              >
                <View style={styles.mintDot} />
                <Text style={[styles.partnerLiveText, { color: isDark ? '#5CE0A8' : '#0F4D38' }]}>
                  {activePartnerName} · live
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
              // Hide a stale partner marker: if no location update has
              // arrived for 2 minutes the partner has likely lost GPS
              // or closed the app, and a frozen ghost marker is worse
              // than none. Live ticks refresh lastSeen continuously.
              partnerLocation={partnerMapLocation}
              partnerProximity={partner?.proximity}
              partnerName={activePartnerName}
              destination={myDestination}
              routeGeometry={activeRouteGeometry}
              alternativeRoutes={myRoute?.alternatives}
              selectedRouteId={selectedRouteOption?.id}
              onSelectRoute={handleSelectRoute}
              isNavigating={isNavigating && !navMinimized}
              focusedTarget={myDestination ? 'destination' : isConnected ? 'partner' : 'user'}
              partnerRouteGeometry={
                showPartnerRoute && myDestination ? partnerRoute?.geometry ?? null : null
              }
              meetRouteGeometry={
                partnerMapMode === 'meet' ? meetRoute?.geometry ?? null : null
              }
              partnerIsMeetStop={partnerMapMode === 'meet'}
              partnerStale={partnerStale}
              onPartnerPress={handlePartnerPress}
              mapStyleUrl={activeMapStyleUrl}
              style={isNavigating && !navMinimized ? styles.fullscreenDriveMap : styles.driveMapBox}
            />
            {/* Partner-route overlay chip (top-left): names whose route
                the dashed line is, with its time/distance and a hide ✕. */}
            {showPartnerRoute && myDestination && (!isNavigating || navMinimized) && (
              <View
                style={[
                  styles.partnerRouteChip,
                  {
                    backgroundColor: isDark
                      ? 'rgba(15, 23, 42, 0.94)'
                      : 'rgba(255, 255, 255, 0.96)',
                    borderColor: colors.line,
                  },
                ]}
              >
                <View style={styles.partnerRouteChipDot} />
                <Text
                  style={[styles.partnerRouteChipText, { color: colors.onSurface }]}
                  numberOfLines={1}
                >
                  {partnerRouteLoading
                    ? `Loading ${activePartnerName}'s route…`
                    : partnerRouteError || !partnerRoute
                      ? `${activePartnerName}'s route unavailable`
                      : `${activePartnerName}'s route · ${Math.max(
                          1,
                          Math.round(partnerRoute.durationSeconds / 60)
                        )} min · ${(partnerRoute.distanceMeters / 1000).toFixed(1)} km`}
                </Text>
                <TouchableOpacity
                  onPress={() => setPartnerMapMode('none')}
                  hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                  accessibilityRole="button"
                  accessibilityLabel={`Hide ${activePartnerName}'s route`}
                >
                  <AppIcon name="close" size={13} color={colors.onSurfaceVariant} />
                </TouchableOpacity>
              </View>
            )}
            {/* Meet-route overlay chip (top-left, amber): my route to
                the partner — via them to the destination when one is
                set (with the detour the stop costs), straight to them
                when none is. */}
            {partnerMapMode === 'meet' && (!isNavigating || navMinimized) && (
              <View
                style={[
                  styles.partnerRouteChip,
                  {
                    backgroundColor: isDark
                      ? 'rgba(15, 23, 42, 0.94)'
                      : 'rgba(255, 255, 255, 0.96)',
                    borderColor: colors.line,
                  },
                ]}
              >
                <View style={[styles.partnerRouteChipDot, { backgroundColor: '#F59E0B' }]} />
                <Text
                  style={[styles.partnerRouteChipText, { color: colors.onSurface }]}
                  numberOfLines={1}
                >
                  {meetRouteLoading || !meetRoute
                    ? `Loading route to ${activePartnerName}…`
                    : myDestination
                      ? `Via ${activePartnerName} · total ${Math.max(
                          1,
                          Math.round(meetRoute.durationSeconds / 60)
                        )} min${
                          meetDetourSeconds && meetDetourSeconds >= 60
                            ? ` (+${Math.round(meetDetourSeconds / 60)} min detour)`
                            : ''
                        }`
                      : `Meeting ${activePartnerName} · ${Math.max(
                          1,
                          Math.round(meetRoute.durationSeconds / 60)
                        )} min · ${(meetRoute.distanceMeters / 1000).toFixed(1)} km away`}
                </Text>
                <TouchableOpacity
                  onPress={() => setPartnerMapMode('none')}
                  hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                  accessibilityRole="button"
                  accessibilityLabel="Exit meet mode"
                >
                  <AppIcon name="close" size={13} color={colors.onSurfaceVariant} />
                </TouchableOpacity>
              </View>
            )}
            {/* Partner action bar (top-center chip row): opened by
                tapping the partner puck or the partner card. Picks
                which partner view the map shows. */}
            {partnerBarOpen && partnerMapLocation && (!isNavigating || navMinimized) && (
              <View
                style={[
                  styles.partnerActionBar,
                  {
                    backgroundColor: isDark
                      ? 'rgba(15, 23, 42, 0.96)'
                      : 'rgba(255, 255, 255, 0.97)',
                    borderColor: colors.line,
                  },
                ]}
              >
                <Text
                  style={[styles.partnerActionBarName, { color: colors.onSurface }]}
                  numberOfLines={1}
                >
                  {activePartnerName}
                </Text>
                <TouchableOpacity
                  onPress={handleShowMeetRoute}
                  style={[
                    styles.partnerActionBtn,
                    partnerMapMode === 'meet' && { backgroundColor: 'rgba(245, 158, 11, 0.16)' },
                  ]}
                  accessibilityRole="button"
                  accessibilityLabel={`Navigate to ${activePartnerName}`}
                >
                  <AppIcon name="navigate" size={13} color="#F59E0B" />
                  <Text style={[styles.partnerActionBtnText, { color: colors.onSurface }]}>
                    Navigate to {activePartnerName}
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={handleShowPartnerRoute}
                  style={[
                    styles.partnerActionBtn,
                    partnerMapMode === 'theirs' && { backgroundColor: 'rgba(45, 212, 167, 0.16)' },
                  ]}
                  accessibilityRole="button"
                  accessibilityLabel={`Show ${activePartnerName}'s route to the destination`}
                >
                  <AppIcon name="destination" size={13} color="#2DD4A7" />
                  <Text style={[styles.partnerActionBtnText, { color: colors.onSurface }]}>
                    Their route
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={() => setPartnerBarOpen(false)}
                  hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                  accessibilityRole="button"
                  accessibilityLabel="Close partner options"
                >
                  <AppIcon name="close" size={13} color={colors.onSurfaceVariant} />
                </TouchableOpacity>
              </View>
            )}
            {/* Map style filter: one pill, tap cycles the basemap style.
                Sits left of DriveMap's own top-right toolbar. Hidden in
                full-screen navigation, where the maneuver HUD owns the
                top of the map. */}
            {(!isNavigating || navMinimized) && (
            <TouchableOpacity
              onPress={cycleMapStyle}
              activeOpacity={0.85}
              style={[
                styles.mapStylePill,
                {
                  backgroundColor: isDark
                    ? 'rgba(15, 23, 42, 0.90)'
                    : 'rgba(255, 255, 255, 0.92)',
                  borderColor: colors.line,
                },
              ]}
              accessibilityRole="button"
              accessibilityLabel={`Map style: ${activeMapStyle.label}. Tap to change.`}
            >
              <AppIcon name="more" size={14} color={colors.onSurface} />
              <Text style={[styles.mapStylePillText, { color: colors.onSurface }]}>
                {activeMapStyle.label}
              </Text>
            </TouchableOpacity>
            )}
            {!myLocation && (
              <View style={[styles.locPendingCard, styles.locPendingOverlay, { backgroundColor: isDark ? colors.surface : colors.surface, borderColor: colors.line }]}>
                <ActivityIndicator size="small" color={colors.cobalt} style={{ marginBottom: Spacing.xs }} />
                <Text style={[styles.locPendingTitle, { color: colors.onBackground }]}>
                  Acquiring live GPS location...
                </Text>
                <Text style={[styles.locPendingSub, { color: colors.onSurfaceVariant }]}>
                  Map is loading while we find you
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
                        ? 'You have arrived at your destination'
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
                    <Text style={{ fontSize: 20 }}>{navVoiceEnabled ? '🔊' : '🔇'}</Text>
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
                  onPress={stopNavigation}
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
                    <Text style={styles.navEcoIcon}> 🍃</Text>
                  </View>
                  <Text style={[styles.navDistanceEtaSub, { color: colors.onSurfaceVariant }]}>
                    {navArrived ? 'You have reached your destination' : 'remaining'}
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
                  accessibilityLabel={`${activePartnerName} is live. Tap for route options: navigate to them, or see their route.`}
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
                        ? 'You have arrived · Tap to expand ↗'
                        : `${activeSteps[navProgress?.currentStepIndex ?? 0]?.maneuver?.instruction || 'Follow route'}${
                            navProgress?.distanceToNextManeuverMeters != null
                              ? ` · in ${formatNavDistance(navProgress.distanceToNextManeuverMeters)}`
                              : ''
                          } · Tap to expand ↗`}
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
                        {myRoute && (
                          <Text style={[styles.routeMetricsText, { color: colors.onSurfaceVariant }]}>
                            {activeDistanceKm} km
                          </Text>
                        )}
                      </View>
                    </View>

                    <TouchableOpacity
                      onPress={() => setDestModalOpen(true)}
                      style={[styles.changeDestBtn, { borderColor: colors.line }]}
                      hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    >
                      <Text style={[styles.changeDestBtnText, { color: colors.cobalt }]}>Change</Text>
                    </TouchableOpacity>
                  </View>

                  {/* Multi-Route Alternatives Horizontal Selector (Matching Image 2) */}
                  {myRoute?.alternatives && myRoute.alternatives.length > 1 && (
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
                              <Text style={[styles.multiRouteTime, { color: isSelected ? '#FFFFFF' : colors.onBackground }]}>
                                {isSelected ? `✓ ${km} km` : `${km} km`}
                              </Text>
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
                      title={isNavigating ? 'Expand Navigation' : 'Start Navigation'}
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
          // Clearing the destination mid-navigation ends the
          // navigation too — route it through the user-facing stop
          // path so the partner gets the navigation_ended notice.
          if (isNavigating) stopNavigation();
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
        canStart={!!myDestination && activeSteps.length > 0}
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
  partnerActionBar: {
    position: 'absolute',
    top: 14,
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 22,
    borderWidth: 1,
    maxWidth: '94%',
    zIndex: 31,
    elevation: 9,
  },
  partnerActionBarName: {
    fontSize: 12,
    fontWeight: '800',
    flexShrink: 1,
  },
  partnerActionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 16,
  },
  partnerActionBtnText: {
    fontSize: 12,
    fontWeight: '700',
  },
  mapStylePill: {
    position: 'absolute',
    top: 14,
    right: 66,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 11,
    paddingVertical: 8,
    borderRadius: 20,
    borderWidth: 1,
    zIndex: 30,
    elevation: 8,
  },
  mapStylePillText: {
    fontSize: 12,
    fontWeight: '700',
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
