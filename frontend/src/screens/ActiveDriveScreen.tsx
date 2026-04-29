import React, { useEffect, useRef, useCallback, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ScrollView,
  Alert,
  ActivityIndicator,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RootStackParamList } from '../navigation/RootNavigator';
import { Colors, Typography, Spacing, BorderRadius, Shadows } from '../utils/tokens';
import {
  useAppState,
  useAppDispatch,
  useChannel,
  broadcastDestinationChange,
} from '../context/AppContext';
import { supabase, authFetch } from '../services/supabaseClient';
import * as locationService from '../services/locationService';
import * as audioService from '../services/audioPlayerService';
import PartnerCard from '../components/PartnerCard';
import MusicCard from '../components/MusicCard';
import VibeBar from '../components/VibeBar';
import IncomingBanner from '../components/IncomingBanner';
import DestinationSheet from '../components/DestinationSheet';

type Props = {
  navigation: NativeStackNavigationProp<RootStackParamList, 'ActiveDrive'>;
};

export default function ActiveDriveScreen({ navigation }: Props): React.ReactElement {
  const appState = useAppState();
  const dispatch = useAppDispatch();
  const channel = useChannel();

  const [locationPermission, setLocationPermission] = useState<boolean | null>(null);
  const [destSheetOpen, setDestSheetOpen] = useState(false);
  const [ending, setEnding] = useState(false);

  // Use a ref to prevent starting location tracking more than once per mount.
  // Without this, the two useEffects (initial mount + partner connected) can both
  // trigger startLocationTracking in the same render cycle, causing redundant calls.
  const trackingStartedRef = useRef(false);

  // Keep always-current refs for the values used in async/interval callbacks.
  // This avoids stale closure bugs without adding to useEffect deps.
  const channelRef = useRef(channel);
  channelRef.current = channel;
  const sessionRef = useRef(appState.session);
  sessionRef.current = appState.session;
  const userRef = useRef(appState.user);
  userRef.current = appState.user;
  const partnerConnectedRef = useRef(appState.partner?.isConnected ?? false);
  partnerConnectedRef.current = appState.partner?.isConnected ?? false;

  // ── Helper: start tracking safely ────────────────────────────────────────
  const startTracking = useCallback(() => {
    const ch = channelRef.current;
    const sess = sessionRef.current;
    const usr = userRef.current;
    if (!ch || !sess || !usr || trackingStartedRef.current) return;
    trackingStartedRef.current = true;
    locationService.startLocationTracking(sess.id, usr.id, ch);
  }, []);

  // ── Location permission + initial location ───────────────────────────────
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

        // Start tracking immediately if partner is already connected
        // (this is the joiner's path where PARTNER_CONNECTED fired before this screen mounted)
        if (partnerConnectedRef.current) {
          startTracking();
        }
      }
    })();
    return () => {
      mounted = false;
    };
    // startTracking is stable (useCallback with no deps), safe to include
  }, [dispatch, startTracking]);

  // ── Start tracking when partner connects (creator's path) ────────────────
  // Partner connects AFTER this screen is mounted, so the initial effect won't
  // catch it. We watch partner.isConnected to trigger tracking.
  useEffect(() => {
    if (
      appState.partner?.isConnected &&
      locationPermission === true &&
      !trackingStartedRef.current
    ) {
      startTracking();
    }
  }, [appState.partner?.isConnected, locationPermission, startTracking]);

  // ── Clean up on unmount ──────────────────────────────────────────────────
  useEffect(() => {
    return () => {
      locationService.stopLocationTracking();
      trackingStartedRef.current = false;
    };
  }, []);

  // ── Guard: navigate home if session is cleared by partner ending the drive ──
  useEffect(() => {
    if (!appState.session) {
      // Session was cleared (by partner or by CLEAR_SESSION action)
      // AppContext already handles cleanup; just navigate home.
      navigation.replace('Home');
    }
  }, [appState.session, navigation]);

  // ── End drive ────────────────────────────────────────────────────────────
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

  const { session, partner, myDestination, user, incomingEvents } = appState;

  // Show only the most recent banner to avoid stacking
  const bannerEvents = incomingEvents.slice(-1);

  return (
    <SafeAreaView style={styles.container} edges={['top', 'bottom']}>
      {/* ── Top banner overlay ─────────────────────────────── */}
      <View style={styles.bannerArea} pointerEvents="box-none">
        {bannerEvents.map((event) => (
          <IncomingBanner
            key={event.id}
            event={event}
            onDismiss={() => dispatch({ type: 'DISMISS_EVENT', payload: event.id })}
          />
        ))}
      </View>

      {/* ── Header ───────────────────────────────────────── */}
      <View style={styles.header}>
        <View>
          <Text style={styles.headerLabel}>Drive Code</Text>
          <Text
            style={styles.headerCode}
            accessibilityLabel={`Session code: ${session?.code}`}
          >
            {session?.code ?? '------'}
          </Text>
        </View>
        <TouchableOpacity
          onPress={handleEndDrive}
          disabled={ending}
          style={styles.endButton}
          accessibilityRole="button"
          accessibilityLabel="End driving session"
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
        >
          {ending ? (
            <ActivityIndicator color={Colors.error} size="small" />
          ) : (
            <Text style={styles.endButtonText}>End Drive</Text>
          )}
        </TouchableOpacity>
      </View>

      {/* ── Scrollable cards ──────────────────────────────── */}
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        {/* Partner proximity card */}
        <PartnerCard
          partner={partner}
          sessionCode={session?.code}
          sessionStatus={session?.status}
        />

        {/* Location permission warning */}
        {locationPermission === false && (
          <View style={styles.warningCard}>
            <Text style={styles.warningText}>
              📍 Location access denied. Proximity data unavailable.
              {'\n'}Grant location permission in Settings to enable this feature.
            </Text>
          </View>
        )}

        {/* Destination card */}
        <TouchableOpacity
          style={styles.card}
          onPress={() => setDestSheetOpen(true)}
          activeOpacity={0.8}
          accessibilityRole="button"
          accessibilityLabel="Edit destination"
        >
          <View style={styles.cardRow}>
            <View style={styles.cardLeft}>
              <Text style={styles.cardLabel}>Your Destination</Text>
              <Text style={styles.cardValue} numberOfLines={2}>
                {myDestination?.name ?? 'No destination set'}
              </Text>
            </View>
            <Text style={styles.editIcon}>✏️</Text>
          </View>
        </TouchableOpacity>

        {/* Music card — key feature */}
        <MusicCard navigation={navigation} />
      </ScrollView>

      {/* ── Vibe bar (bottom) ─────────────────────────────── */}
      <VibeBar />

      {/* ── Destination bottom sheet ──────────────────────── */}
      <DestinationSheet
        isOpen={destSheetOpen}
        onClose={() => setDestSheetOpen(false)}
        onSelect={(dest) => {
          dispatch({ type: 'SET_MY_DESTINATION', payload: dest });
          setDestSheetOpen(false);
          if (channel && user) {
            broadcastDestinationChange(channel, dest.name, user.displayName);
          }
        }}
        onClear={() => {
          dispatch({ type: 'SET_MY_DESTINATION', payload: null });
          setDestSheetOpen(false);
        }}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  bannerArea: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: 100,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: Spacing.xl,
    paddingVertical: Spacing.md,
    backgroundColor: Colors.background,
  },
  headerLabel: { ...Typography.labelMd, color: Colors.onSurfaceVariant, marginBottom: 2 },
  headerCode: {
    ...Typography.headlineMd,
    color: Colors.primary,
    letterSpacing: 4,
  },
  endButton: {
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.sm,
    borderRadius: BorderRadius.full,
    backgroundColor: Colors.errorContainer,
    minWidth: 80,
    alignItems: 'center',
  },
  endButtonText: { ...Typography.labelLg, color: Colors.error },
  scroll: { flex: 1 },
  scrollContent: {
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.sm,
    paddingBottom: Spacing.xl,
    gap: Spacing.md,
  },
  card: {
    backgroundColor: Colors.surfaceContainerLowest,
    borderRadius: BorderRadius.lg,
    padding: Spacing.lg,
    ...Shadows.card,
  },
  cardRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
  },
  cardLeft: { flex: 1, marginRight: Spacing.md },
  cardLabel: { ...Typography.labelMd, color: Colors.onSurfaceVariant, marginBottom: 4 },
  cardValue: { ...Typography.titleMd, color: Colors.onSurface },
  editIcon: { fontSize: 18, marginTop: 2 },
  warningCard: {
    backgroundColor: Colors.errorContainer,
    borderRadius: BorderRadius.md,
    padding: Spacing.md,
  },
  warningText: { ...Typography.bodyMd, color: Colors.error, lineHeight: 22 },
});
