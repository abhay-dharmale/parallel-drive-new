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
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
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
  broadcastSessionDecision,
  broadcastRouteProposal,
  broadcastRouteDecision,
} from '../context/AppContext';
import { supabase, authFetch } from '../services/supabaseClient';
import { clearActiveSession } from '../services/sessionStorage';
import * as locationService from '../services/locationService';
import * as audioService from '../services/audioPlayerService';
import DestinationModal from '../components/DestinationModal';
import MusicTab from '../components/MusicTab';
import TwoPointsThreadVisual from '../components/TwoPointsThreadVisual';
import StatusSheet from '../components/StatusSheet';
import NavigationHUD from '../components/NavigationHUD';
import SessionContinuationModal from '../components/SessionContinuationModal';
import RouteProposalModal from '../components/RouteProposalModal';
import NotificationSettingsModal from '../components/NotificationSettingsModal';
import AppIcon from '../components/AppIcon';
import { shareSessionInvite } from '../utils/shareUtils';
import {
  fetchDrivingRoute,
  hasMovedMaterially,
  cancelPendingRouteRequest,
  RouteResult,
  RouteOption,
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

export default function ActiveDriveScreen({ navigation, previewOverrides }: Props): React.ReactElement {
  const { colors, isDark, setMode } = useTheme();
  const insets = useSafeAreaInsets();

  const appState = useAppState();
  const dispatch = useAppDispatch();
  const channel = useChannel();
  const { notify, registerNavigationHandler } = useNotification();

  const [activeTab, setActiveTab] = useState<ActiveTab>(previewOverrides?.initialTab ?? 'drive');
  const [destModalOpen, setDestModalOpen] = useState(false);
  const [statusSheetOpen, setStatusSheetOpen] = useState(false);
  const [navHudOpen, setNavHudOpen] = useState(false);
  const [endConfirmOpen, setEndConfirmOpen] = useState(false);
  const [ending, setEnding] = useState(false);
  const [copiedCodeToast, setCopiedCodeToast] = useState(false);
  const [notificationSettingsVisible, setNotificationSettingsVisible] = useState(false);
  const [selectedRouteId, setSelectedRouteId] = useState<string | null>(null);

  // Proximity smoothing (3-sample moving average)
  const [smoothedDistance, setSmoothedDistance] = useState<number | null>(null);
  const distanceHistoryRef = useRef<number[]>([]);

  // Elapsed time state
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  // Temporary partner status display (20s dissolve)
  const [partnerStatus, setPartnerStatus] = useState<{ emoji: string; text?: string } | null>(null);
  const statusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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

  // Drive Elapsed Timer
  useEffect(() => {
    const startTime = appState.session?.activatedAt
      ? new Date(appState.session.activatedAt).getTime()
      : Date.now();
    const interval = setInterval(() => {
      setElapsedSeconds(Math.max(0, Math.floor((Date.now() - startTime) / 1000)));
    }, 1000);
    return () => clearInterval(interval);
  }, [appState.session?.activatedAt]);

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

  // Auto-switch to midnight dark theme when partner connects (Spec 3.6)
  useEffect(() => {
    if (appState.partner?.isConnected && !isDark) {
      setMode('dark');
    }
  }, [appState.partner?.isConnected, isDark, setMode]);

  // Watch for incoming partner vibes/status and show temporary pill for 20s
  useEffect(() => {
    if (appState.lastVibe) {
      setPartnerStatus({
        emoji: appState.lastVibe.emoji || '✨',
      });
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});

      if (statusTimerRef.current) clearTimeout(statusTimerRef.current);
      statusTimerRef.current = setTimeout(() => {
        setPartnerStatus(null);
      }, 20000);
    }
  }, [appState.lastVibe]);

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
    setEndConfirmOpen(false);
    setEnding(true);
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {});

    try {
      if (channel) {
        broadcastSessionDecision(
          channel,
          'end_now',
          new Date().toISOString(),
          new Date().toISOString(),
          new Date().toISOString()
        );
      }

      if (appState.session?.id) {
        await authFetch(`/api/sessions/${appState.session.id}/end`, {
          method: 'PATCH',
        }).catch(() => {});
      }

      await clearActiveSession();
      await locationService.stopLocationTracking();
      await audioService.unloadAudio().catch(() => {});

      dispatch({ type: 'CLEAR_SESSION' });
      navigation.replace('Home');
    } catch {
      navigation.replace('Home');
    } finally {
      setEnding(false);
    }
  }, [channel, appState.session?.id, dispatch, navigation]);

  // Route calculation to destination
  const { myLocation, myDestination, partner } = appState;
  const [myRoute, setMyRoute] = useState<RouteResult | null>(null);

  useEffect(() => {
    if (myLocation && myDestination) {
      fetchDrivingRoute(
        myLocation,
        { latitude: myDestination.lat, longitude: myDestination.lng },
        { purpose: 'destination' }
      )
        .then((res) => {
          if (res) setMyRoute(res);
        })
        .catch(() => {});
    }
  }, [myLocation?.latitude, myLocation?.longitude, myDestination?.lat, myDestination?.lng]);

  const isConnected = previewOverrides?.forceConnected ?? (partner?.isConnected ?? false);
  const activePartnerName = previewOverrides?.partnerName ?? partner?.displayName ?? 'Partner';
  const effectiveDistance = previewOverrides?.distanceMeters ?? smoothedDistance;
  const effectiveBearing = previewOverrides?.bearingDegrees ?? partner?.proximity?.bearingDegrees ?? null;
  const effectiveElapsedSeconds = previewOverrides?.elapsedSeconds ?? elapsedSeconds;
  const effectiveDestinationName = previewOverrides?.destinationName ?? myDestination?.name ?? null;
  const effectiveMyEtaMinutes = previewOverrides?.myEtaMinutes ?? (myRoute ? Math.max(1, Math.round(myRoute.durationSeconds / 60)) : null);
  const effectivePartnerEtaMinutes = previewOverrides?.partnerEtaMinutes ?? (myRoute ? Math.max(1, Math.round(myRoute.durationSeconds / 60)) : null);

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

  // Formatted distance display (hero 112pt)
  const { distNumber, distUnit } = useMemo(() => {
    if (effectiveDistance === null) return { distNumber: '--', distUnit: 'km' };
    if (effectiveDistance >= 1000) {
      return {
        distNumber: (effectiveDistance / 1000).toFixed(1),
        distUnit: 'km',
      };
    }
    return {
      distNumber: String(Math.round(effectiveDistance)),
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
      edges={['top']}
    >
      {/* ── Top Bar ─────────────────────────────────────────────── */}
      <View style={styles.topBar}>
        {isConnected ? (
          // Live partner status chip
          <View style={styles.livePartnerRow}>
            <View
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
            >
              <View style={styles.mintDot} />
              <Text style={[styles.partnerLiveText, { color: isDark ? '#5CE0A8' : '#0F4D38' }]}>
                {activePartnerName} · live
              </Text>
            </View>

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

        {/* Top Right: Timer & Close Action */}
        <View style={styles.topRightActions}>
          {isConnected && (
            <Text style={[styles.elapsedTimerText, { color: colors.onSurfaceVariant }]}>
              {elapsedFormatted}
            </Text>
          )}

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

      {/* ── Main Tab Content ────────────────────────────────────── */}
      <View style={styles.content}>
        {activeTab === 'drive' ? (
          <ScrollView
            style={styles.driveScroll}
            contentContainerStyle={styles.driveScrollContent}
            showsVerticalScrollIndicator={false}
          >
            {isConnected ? (
              /* ── 2027 Live Connected State ─────────────────────── */
              <View style={styles.liveStateContainer}>
                {/* Hero Distance (112pt) */}
                <View style={styles.heroDistanceRow}>
                  <Text style={[styles.heroDistanceNumber, { color: colors.ink }]}>
                    {distNumber}
                  </Text>
                  <Text style={[styles.heroDistanceUnit, { color: colors.ink }]}>
                    {distUnit}
                  </Text>
                </View>

                {/* Natural Language Direction Sentence */}
                <Text style={[styles.directionSentence, { color: colors.muted }]}>
                  {directionSentence}
                </Text>

                {/* Visual Two-Point Concentric Rings & Connecting Thread */}
                <View style={styles.twoPointsVisualBox}>
                  <TwoPointsThreadVisual
                    mode="live"
                    distanceMeters={effectiveDistance}
                    bearingDegrees={effectiveBearing}
                    partnerName={activePartnerName}
                    isTogether={isTogether}
                    isFarApart={isFarApart}
                    isSignalLost={isSignalLost}
                    isDark={isDark}
                    size={300}
                  />
                </View>

                {/* Dual ETA Cards (when destination set) */}
                {effectiveDestinationName && effectiveMyEtaMinutes !== null && (
                  <TouchableOpacity
                    onPress={() => setNavHudOpen(true)}
                    activeOpacity={0.88}
                    style={[
                      styles.dualEtaContainer,
                      {
                        backgroundColor: isDark ? colors.surface : colors.surface,
                        borderColor: colors.line,
                      },
                    ]}
                    accessibilityRole="button"
                    accessibilityLabel="Open in-app turn-by-turn navigation"
                  >
                    <View style={styles.etaCol}>
                      <Text style={[styles.etaLabel, { color: colors.muted }]}>
                        You reach {effectiveDestinationName}
                      </Text>
                      <Text style={[styles.etaTime, { color: colors.ink }]}>
                        {effectiveMyEtaMinutes} min
                      </Text>
                    </View>

                    <View style={[styles.etaDivider, { backgroundColor: colors.line }]} />

                    <View style={styles.etaCol}>
                      <Text style={[styles.etaLabel, { color: colors.muted }]}>
                        {activePartnerName} reaches
                      </Text>
                      <Text style={[styles.etaTime, { color: colors.ink }]}>
                        {effectivePartnerEtaMinutes} min
                      </Text>
                    </View>
                  </TouchableOpacity>
                )}

                {/* Navigation trigger button if destination is set */}
                {myDestination && (
                  <TouchableOpacity
                    onPress={() => setNavHudOpen(true)}
                    style={[styles.startNavButton, { backgroundColor: colors.cobalt }]}
                    accessibilityRole="button"
                    accessibilityLabel="Start in-app road navigation"
                  >
                    <AppIcon name="navigate" size={18} color="#FFFFFF" style={{ marginRight: 6 }} />
                    <Text style={styles.startNavButtonText}>Start Navigation</Text>
                  </TouchableOpacity>
                )}
              </View>
            ) : (
              /* ── 2027 Waiting State ────────────────────────────── */
              <View style={styles.waitingStateContainer}>
                {/* Visual Two-Point in Waiting Mode (dashed empty partner ring) */}
                <View style={styles.waitingVisualBox}>
                  <TwoPointsThreadVisual
                    mode="waiting"
                    isDark={isDark}
                    size={280}
                  />
                </View>

                {/* Waiting Copy */}
                <Text style={[styles.waitingTitle, { color: colors.onBackground }]}>
                  Waiting for your partner
                </Text>
                <Text style={[styles.waitingSubtitle, { color: colors.onSurfaceVariant }]}>
                  The thread connects when they join.
                </Text>

                {/* Actions */}
                <View style={styles.waitingActions}>
                  <TouchableOpacity
                    onPress={handleShareInvite}
                    activeOpacity={0.88}
                    style={[
                      styles.shareCodeButton,
                      { backgroundColor: isDark ? colors.surfaceContainerHighest : '#0A1230' },
                    ]}
                    accessibilityRole="button"
                    accessibilityLabel="Share drive code"
                  >
                    <AppIcon name="share" size={18} color="#FFFFFF" style={{ marginRight: 8 }} />
                    <Text style={styles.shareCodeButtonText}>Share code</Text>
                  </TouchableOpacity>

                  <TouchableOpacity
                    onPress={() => setDestModalOpen(true)}
                    activeOpacity={0.7}
                    style={[
                      styles.addDestChip,
                      {
                        backgroundColor: isDark ? colors.surface : colors.surface,
                        borderColor: colors.line,
                      },
                    ]}
                    accessibilityRole="button"
                    accessibilityLabel="Add destination"
                  >
                    <AppIcon
                      name={myDestination ? 'destination' : 'add'}
                      size={16}
                      color={colors.cobalt}
                      style={{ marginRight: 6 }}
                    />
                    <Text style={[styles.addDestChipText, { color: colors.cobalt }]}>
                      {myDestination ? myDestination.name : 'Add destination'}
                    </Text>
                  </TouchableOpacity>
                </View>
              </View>
            )}
          </ScrollView>
        ) : (
          <View style={styles.musicContainer}>
            <MusicTab />
          </View>
        )}
      </View>

      {/* ── 2027 Floating Bottom Dock ───────────────────────────── */}
      <View style={[styles.dockContainer, { paddingBottom: Math.max(insets.bottom, 12) }]}>
        <View
          style={[
            styles.dockPill,
            {
              backgroundColor: isDark ? 'rgba(15, 22, 49, 0.92)' : 'rgba(255, 255, 255, 0.92)',
              borderColor: colors.line,
            },
          ]}
        >
          {/* Drive Tab Pill */}
          <TouchableOpacity
            onPress={() => setActiveTab('drive')}
            activeOpacity={0.8}
            style={[
              styles.dockTabBtn,
              activeTab === 'drive' && {
                backgroundColor: isDark ? '#EEF2FF' : '#0A1230',
              },
            ]}
            accessibilityRole="tab"
            accessibilityState={{ selected: activeTab === 'drive' }}
            accessibilityLabel="Drive tab"
          >
            <View style={{ flexDirection: 'row', alignItems: 'center' }}>
              <AppIcon
                name="drive"
                size={18}
                color={
                  activeTab === 'drive'
                    ? isDark
                      ? '#0A1230'
                      : '#FFFFFF'
                    : colors.onSurfaceVariant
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
                        : colors.onSurfaceVariant,
                  },
                ]}
              >
                Drive
              </Text>
            </View>
          </TouchableOpacity>

          {/* Center Action (FAB) */}
          <TouchableOpacity
            onPress={() => {
              if (isConnected) {
                setStatusSheetOpen(true);
              } else {
                setDestModalOpen(true);
              }
            }}
            activeOpacity={0.85}
            style={[styles.dockCenterFab, { backgroundColor: colors.cobalt }]}
            accessibilityRole="button"
            accessibilityLabel={isConnected ? 'Open status menu' : 'Add destination'}
          >
            <AppIcon
              name={isConnected ? 'more' : 'add'}
              size={20}
              color="#FFFFFF"
            />
          </TouchableOpacity>

          {/* Music Tab Pill */}
          <TouchableOpacity
            onPress={() => setActiveTab('music')}
            activeOpacity={0.8}
            style={[
              styles.dockTabBtn,
              activeTab === 'music' && {
                backgroundColor: isDark ? '#EEF2FF' : '#0A1230',
              },
            ]}
            accessibilityRole="tab"
            accessibilityState={{ selected: activeTab === 'music' }}
            accessibilityLabel="Music tab"
          >
            <View style={{ flexDirection: 'row', alignItems: 'center' }}>
              <AppIcon
                name="music"
                size={18}
                color={
                  activeTab === 'music'
                    ? isDark
                      ? '#0A1230'
                      : '#FFFFFF'
                    : colors.onSurfaceVariant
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
                        : colors.onSurfaceVariant,
                  },
                ]}
              >
                Music
              </Text>
            </View>
          </TouchableOpacity>
        </View>
      </View>

      {/* ── Status Bottom Sheet ─────────────────────────────────── */}
      <StatusSheet
        visible={statusSheetOpen}
        onClose={() => setStatusSheetOpen(false)}
        partnerName={partner?.displayName || 'Partner'}
      />

      {/* ── Turn-by-Turn In-App Navigation HUD ──────────────────── */}
      {myDestination && (
        <NavigationHUD
          visible={navHudOpen}
          onClose={() => setNavHudOpen(false)}
          destination={{
            name: myDestination.name,
            latitude: myDestination.lat,
            longitude: myDestination.lng,
          }}
          initialRoute={
            myRoute || {
              distanceMeters: 64000,
              durationSeconds: 2520,
              geometry: { type: 'LineString', coordinates: [] },
              fetchedAt: Date.now(),
              steps: [
                {
                  name: myDestination.name || 'Lonavala',
                  distanceMeters: 400,
                  durationSeconds: 45,
                  maneuver: {
                    type: 'turn',
                    modifier: 'straight',
                    location: [73.8567, 18.5204],
                    instruction: 'Head north toward ' + (myDestination.name || 'destination'),
                    icon: 'go-straight',
                  },
                },
              ],
            }
          }
        />
      )}

      {/* ── Destination Modal ───────────────────────────────────── */}
      <DestinationModal
        isOpen={destModalOpen}
        onClose={() => setDestModalOpen(false)}
        currentDestination={myDestination}
        onClear={async () => {
          dispatch({ type: 'SET_MY_DESTINATION', payload: null });
          if (channel) {
            broadcastDestinationClear(channel, appState.user?.displayName || 'Driver', appState.user?.id || '');
          }
          if (appState.session?.id) {
            try {
              await supabase
                .from('sessions')
                .update({
                  destination_name: null,
                  destination_lat: null,
                  destination_lng: null,
                })
                .eq('id', appState.session.id);
            } catch {}
          }
          setDestModalOpen(false);
        }}
        onSelect={async (dest: any) => {
          dispatch({ type: 'SET_MY_DESTINATION', payload: dest });
          if (channel) {
            broadcastDestinationSet(channel, dest, appState.user?.displayName || 'Driver', appState.user?.id || '');
          }
          if (appState.session?.id) {
            try {
              await supabase
                .from('sessions')
                .update({
                  destination_name: dest.name,
                  destination_lat: dest.latitude,
                  destination_lng: dest.longitude,
                })
                .eq('id', appState.session.id);
            } catch {}
          }
          setDestModalOpen(false);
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
              <TouchableOpacity
                onPress={handleConfirmEndDrive}
                disabled={ending}
                style={styles.endConfirmDestructiveBtn}
                accessibilityRole="button"
                accessibilityLabel="End drive for both"
              >
                {ending ? (
                  <ActivityIndicator color="#FFFFFF" size="small" />
                ) : (
                  <Text style={styles.endConfirmDestructiveText}>End drive</Text>
                )}
              </TouchableOpacity>

              <TouchableOpacity
                onPress={() => setEndConfirmOpen(false)}
                style={[
                  styles.keepDrivingBtn,
                  {
                    backgroundColor: isDark
                      ? colors.surfaceContainerHigh
                      : colors.surfaceContainer,
                  },
                ]}
                accessibilityRole="button"
                accessibilityLabel="Keep driving"
              >
                <Text style={[styles.keepDrivingText, { color: colors.onBackground }]}>
                  Keep driving
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* Notification Settings Modal */}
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
  dockPill: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: BorderRadius.full,
    padding: 6,
    borderWidth: 1,
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.15,
    shadowRadius: 16,
    elevation: 6,
    gap: 6,
  },
  dockTabBtn: {
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: BorderRadius.full,
  },
  dockTabText: {
    fontSize: 15,
    fontWeight: '600',
    letterSpacing: -0.2,
  },
  dockCenterFab: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#1B46F5',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 8,
    elevation: 4,
  },
  dockFabIcon: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '700',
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
});
