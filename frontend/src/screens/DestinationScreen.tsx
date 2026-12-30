import React, { useState, useRef, useCallback, useEffect } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TextInput,
  Pressable,
  ScrollView,
  ActivityIndicator,
  KeyboardAvoidingView,
  Keyboard,
  Platform,
  useWindowDimensions,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as Location from 'expo-location';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RouteProp } from '@react-navigation/native';
import { RootStackParamList } from '../navigation/RootNavigator';
import { Typography, Spacing, BorderRadius } from '../utils/tokens';
import { useTheme } from '../utils/theme';
import { searchPlaces, GeocodingResult } from '../services/geocodingService';
import { authFetch, warmUpBackendAndAuth } from '../services/supabaseClient';
import { transientFailureCopy } from '../services/requestRetry';
import { saveActiveSession } from '../services/sessionStorage';
import { changeDestination } from '../services/destinationSave';
import { newEventId } from '../utils/eventId';
import { useNotification } from '../context/NotificationContext';
import {
  getDistanceMeters,
  fetchDrivingRoute,
  setPreferredRouteId,
  RouteResult,
} from '../services/routingService';
import DriveMap from '../components/DriveMap';
import { useMapStyle } from '../components/MapActionBar';
import {
  useAppDispatch,
  useAppState,
  useSetupChannel,
  useChannel,
  broadcastDestinationSet,
  DestinationData,
} from '../context/AppContext';
import AppIcon from '../components/AppIcon';
import AppButton from '../components/AppButton';
import { useTapGuard } from '../hooks/useTapGuard';
import {
  GROUP_LOCATION_CONSENT,
  createdDriveSize,
  normalizeRosterEntries,
} from '../utils/participants';
import { clientCapabilityFields } from '../services/sessionGroup';
import { keepPickedRoute, previewOrigin } from '../utils/previewRoute';
import { useKeyboardHeight } from '../utils/useKeyboardHeight';

const START_ACTION_LABEL = 'Start driving';

// Compact C named rows. Dot colours are the colours people get on
// the map: cobalt for you, then the participant palette in the
// order a group sees them (legacy partner mint, then rose/cyan/
// lime); counts stay MAX_PARTICIPANT_OPTIONS.
const DRIVER_COUNT_OPTIONS = [
  { count: 2, name: 'Pair', desc: 'You + 1 guest' },
  { count: 3, name: 'Trio', desc: 'You + 2 guests' },
  { count: 4, name: 'Group', desc: 'You + 3 guests' },
  { count: 5, name: 'Full convoy', desc: 'You + 4 guests' },
] as const;
const DRIVER_DOT_COLORS = ['#1B46F5', '#10B981', '#F43F5E', '#06B6D4', '#84CC16'] as const;

type Props = {
  navigation: NativeStackNavigationProp<RootStackParamList, 'Destination'>;
  route: RouteProp<RootStackParamList, 'Destination'>;
};

export default function DestinationScreen({ navigation, route }: Props): React.ReactElement {
  const { colors, isDark, toggleTheme } = useTheme();
  const { notify } = useNotification();
  const { displayName, sessionId: routeSessionId, mode } = route.params;
  const initialQuery = (route.params as any)?.initialQuery ?? '';
  const initialResults = (route.params as any)?.initialResults ?? [];
  const initialSelected = (route.params as any)?.initialSelected ?? null;
  const dispatch = useAppDispatch();
  const appState = useAppState();
  const setupChannel = useSetupChannel();
  const existingChannel = useChannel();

  const [query, setQuery] = useState(initialQuery);
  const [results, setResults] = useState<GeocodingResult[]>(initialResults);
  const [selected, setSelected] = useState<GeocodingResult | null>(initialSelected);
  const [searching, setSearching] = useState(false);
  // The last finished search found nothing (or could not be reached).
  const [noMatches, setNoMatches] = useState(false);
  // While typing, the space belongs to the results.
  const { keyboardHeight } = useKeyboardHeight();
  const typing = keyboardHeight > 0;
  // Short phone or big text: the title and Start button fold away
  // too, or no result would fit above the keyboard.
  const { height: windowHeight, fontScale } = useWindowDimensions();
  const cramped = typing && windowHeight - keyboardHeight < 480 * fontScale;
  // Group drives: capacity chosen at create. 2 is the classic pair
  // and stays the default; up to 5 drivers can share one code.
  const [maxParticipants, setMaxParticipants] = useState(2);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // PR-4 shared in-flight guard: Start/Skip double-tap (or Start
  // then Skip) creates exactly one session.
  const createGuard = useTapGuard();
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchRequestRef = useRef(0);

  const userLocation = appState.myLocation;
  const userLocationRef = useRef(userLocation);
  userLocationRef.current = userLocation;

  // Route preview (alternatives on a map) for the currently selected destination
  const [previewRoute, setPreviewRoute] = useState<RouteResult | null>(null);
  const [previewRouteId, setPreviewRouteId] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  // Same map action bar + theme-synced style as the drive screen.
  const { activeMapStyle, activeMapStyleUrl, selectMapStyle, cycleMapStyle } = useMapStyle(isDark);

  // This is the last screen before the "Start driving" tap: re-warm
  // the backend function here (freshness-windowed in the helper) so
  // the create POST doesn't pay a Vercel cold start.
  useEffect(() => {
    warmUpBackendAndAuth();
  }, []);

  // Warm up GPS coordinates in the background while user searches so ActiveDrive opens with instant map & ETA
  useEffect(() => {
    if (appState.myLocation) return;
    let cancelled = false;
    (async () => {
      try {
        const perm = await Location.getForegroundPermissionsAsync();
        if (perm.status !== 'granted' || cancelled) return;
        const last = await Location.getLastKnownPositionAsync();
        if (last && !cancelled) {
          dispatch({
            type: 'SET_MY_LOCATION',
            payload: {
              latitude: last.coords.latitude,
              longitude: last.coords.longitude,
            },
          });
        }
        const current = await Location.getCurrentPositionAsync({
          accuracy: Location.Accuracy.Balanced,
        });
        if (current && !cancelled) {
          dispatch({
            type: 'SET_MY_LOCATION',
            payload: {
              latitude: current.coords.latitude,
              longitude: current.coords.longitude,
            },
          });
        }
      } catch {}
    })();
    return () => {
      cancelled = true;
    };
  }, [appState.myLocation, dispatch]);

  const handleQueryChange = useCallback((text: string) => {
    setQuery(text);
    setSelected(null);
    setNoMatches(false);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    // 250ms debounce, with a stale-response guard: a slow earlier search must
    // never overwrite the results of a newer one, or refill a cleared box.
    const requestId = ++searchRequestRef.current;
    if (text.trim().length < 2) {
      setResults([]);
      setSearching(false);
      return;
    }
    debounceRef.current = setTimeout(async () => {
      setSearching(true);
      const places = await searchPlaces(text, userLocationRef.current);
      if (searchRequestRef.current !== requestId) return;
      setResults(places);
      setNoMatches(places.length === 0);
      setSearching(false);
    }, 250);
  }, []);

  // Fetch route options as soon as a destination is picked, so alternatives are
  // visible (and selectable) BEFORE the drive starts — previously routes only
  // appeared later on the drive screen, after the destination was already locked in.
  const previewFromRef = useRef(userLocation);
  previewFromRef.current = previewOrigin(previewFromRef.current, userLocation);
  const previewFrom = previewFromRef.current;
  useEffect(() => {
    if (!selected || !previewFrom) {
      setPreviewRoute(null);
      setPreviewRouteId(null);
      return;
    }
    let cancelled = false;
    setPreviewLoading(true);
    fetchDrivingRoute(
      previewFrom,
      { latitude: selected.lat, longitude: selected.lng },
      { purpose: 'destination-preview' }
    )
      .then((res) => {
        if (cancelled) return;
        setPreviewRoute(res);
        setPreviewRouteId((picked) => keepPickedRoute(picked, res?.alternatives));
      })
      .catch(() => {
        if (!cancelled) setPreviewRoute(null);
      })
      .finally(() => {
        if (!cancelled) setPreviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selected?.lat, selected?.lng, previewFrom?.latitude, previewFrom?.longitude]);

  // R2-5: a sessionId arriving via route params is only trusted
  // when it IS the session this device already holds in state
  // (join flow sets state before navigating; start flow passes '').
  // Anything else — a crafted deep link, a dev fixture — must not
  // broadcast a destination into a drive or persist against it.
  const sessionMismatch =
    !!routeSessionId && appState.session?.id !== routeSessionId;
  // Partner-facing name comes from our own state when we have it,
  // never solely from route params.
  const trustedDisplayName =
    appState.user?.displayName?.trim() || displayName;

  const proceedToDrive = useCallback(
    async (destinationResult: GeocodingResult | null) => {
      if (sessionMismatch) {
        setError('This destination link does not match your current drive.');
        return;
      }
      if (!createGuard.tryAcquire('start-drive')) return;
      let succeeded = false;
      setLoading(true);
      setError(null);

      try {
        let activeSessionId = routeSessionId;

        // Start mode: create session via backend if not already created
        if (mode === 'start' && !activeSessionId) {
          const resp = await authFetch('/api/sessions/create', {
          timeoutMs: 12000,
            method: 'POST',
            body: JSON.stringify({
              displayName: trustedDisplayName,
              maxParticipants,
              ...clientCapabilityFields(),
            }),
          });

          if (!resp.ok) {
            const errData = await resp.json().catch(() => ({}));
            // Never surface raw server auth copy to the user.
            const friendly =
              transientFailureCopy(
                { status: resp.status, code: (errData as any).code },
                START_ACTION_LABEL
              ) ?? ((errData as any).error || 'Failed to create drive');
            throw new Error(friendly);
          }

          const data = await resp.json();
          const newSessionId = data.sessionId ?? data.session?.id;
          const newCode = data.code ?? data.session?.code;
          const newStatus = data.status ?? data.session?.status ?? 'waiting';

          if (!newSessionId) {
            throw new Error('Server did not return a valid session ID');
          }

          activeSessionId = newSessionId;
          const created = createdDriveSize(maxParticipants, data.maxParticipants);
          if (created.reduced) {
            notify({
              id: 'drive-size-reduced',
              title: `This drive is for ${created.size} cars`,
              message: 'Bigger group drives are not available right now.',
              type: 'info',
              priority: 'high',
              duration: 6000,
            });
          }
          const myUserId = appState.user?.id ?? data.userId ?? '';

          dispatch({
            type: 'SET_USER',
            payload: { id: myUserId, displayName: trustedDisplayName },
          });
          dispatch({
            type: 'SET_SESSION',
            payload: {
              id: activeSessionId,
              code: newCode,
              status: newStatus,
              maxParticipants: created.size,
              codeLocked: false,
              hostId: data.hostId,
            },
          });
          const createdEntries = normalizeRosterEntries(data.participants);
          if (createdEntries.length > 0) {
            dispatch({
              type: 'SET_PARTICIPANTS',
              payload: {
                entries: createdEntries,
                maxParticipants: data.maxParticipants,
              },
            });
          }

          // Persist session context in background (do not block navigation transition)
          void saveActiveSession({
            version: 1,
            sessionId: activeSessionId,
            role: 'creator',
            userId: myUserId,
            createdAt: new Date().toISOString(),
          }).catch(() => {});

          // Join realtime channel immediately
          setupChannel(activeSessionId, myUserId);
        }

        // Apply selected destination
        if (destinationResult) {
          const destPayload: DestinationData = {
            name: destinationResult.name,
            lat: destinationResult.lat,
            lng: destinationResult.lng,
          };

          const changeId = newEventId('dest-change');
          const myId = appState.user?.id || '';
          const lastChange = appState.user
            ? {
                userId: appState.user.id,
                displayName: trustedDisplayName,
                atMs: Date.now(),
                kind: 'set' as const,
              }
            : null;
          // setupChannel is idempotent per session now (returns the live
          // channel), so this can no longer create a second channel
          // generation the way it used to when existingChannel was stale.
          const channel = existingChannel || (activeSessionId ? setupChannel(activeSessionId, myId) : null);
          // Not awaited: the drive opens at once. Saved first, then
          // announced (services/destinationSave.ts).
          void changeDestination({
            fetcher: authFetch,
            sessionId: activeSessionId,
            destination: destPayload,
            changeId,
            alone: mode === 'start',
            apply: () =>
              dispatch({
                type: 'SET_MY_DESTINATION',
                payload: { destination: destPayload, lastChange, changeId },
              }),
            confirm: (serverVersion) =>
              dispatch({
                type: 'CONFIRM_DESTINATION',
                payload: { changeId, destination: destPayload, serverVersion, lastChange },
              }),
            rollback: () => dispatch({ type: 'ROLLBACK_DESTINATION', payload: { changeId } }),
            broadcast: (serverVersion) => {
              if (channel) {
                broadcastDestinationSet(channel, destPayload, trustedDisplayName, myId, serverVersion);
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

          // Carry the route the user picked in the preview into the drive screen.
          if (previewRouteId) {
            setPreferredRouteId(previewRouteId);
          }
        }

        succeeded = true;
        navigation.reset({
          index: 0,
          routes: [{ name: 'ActiveDrive' }],
        });
      } catch (err: any) {
        const rawMsg = err?.message || 'Something went wrong. Please try again.';
        const cleanMsg = transientFailureCopy({ message: rawMsg }, START_ACTION_LABEL) ?? rawMsg;
        setError(cleanMsg);
      } finally {
        setLoading(false);
        // On success the guard stays latched: this screen is being
        // replaced, and releasing would reopen a same-frame second
        // create. On failure the user must be able to retry.
        if (!succeeded) createGuard.release('start-drive');
      }
    },
    [
      routeSessionId,
      sessionMismatch,
      trustedDisplayName,
      mode,
      displayName,
      dispatch,
      setupChannel,
      existingChannel,
      appState.user?.id,
      navigation,
      previewRouteId,
      createGuard,
      maxParticipants,
      notify,
    ]
  );

  return (
    <SafeAreaView
      style={[styles.container, { backgroundColor: colors.background }]}
      edges={['top', 'bottom']}
    >
      <KeyboardAvoidingView
        style={styles.keyboardContainer}
        behavior="padding"
        enabled={typing}
      >
        <View style={styles.content}>
          {/* Top Bar with Back Chevron & Consistent Theme Toggle */}
          <View style={styles.topBar}>
            <Pressable
              onPress={() => navigation.goBack()}
              style={({ pressed }) => [styles.backButton, { opacity: pressed ? 0.7 : 1 }]}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel="Back"
            >
              <AppIcon name="back" size={24} color={colors.textPrimary} />
            </Pressable>
            <View style={{ flex: 1 }} />
            <Pressable
              onPress={toggleTheme}
              style={({ pressed }) => [
                styles.themeToggleBtn,
                {
                  backgroundColor: isDark ? colors.surfaceContainer : colors.surface,
                  borderColor: colors.borderDefault,
                  opacity: pressed ? 0.75 : 1,
                },
              ]}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={`Switch to ${isDark ? 'light' : 'dark'} mode`}
            >
              <AppIcon
                name="theme"
                size={20}
                color={colors.textPrimary}
              />
            </Pressable>
          </View>

          {/* Heading */}
          {!cramped && <View style={styles.header}>
            <Text style={[Typography.screenTitle, { color: colors.textPrimary, marginBottom: Spacing.xs }]}>
              Where to?
            </Text>
            <Text style={[Typography.secondary2027, { color: colors.textSecondary }]}>
              {mode === 'join' && appState.myDestination
                ? `${appState.myDestination.name} is already set — just tap Start driving to use it, or pick a different destination below.`
                : 'Optional. Gives everyone an arrival time.'}
            </Text>
          </View>}

          {/* Pill Search Field */}
          <View
            style={[
              styles.searchPill,
              {
                backgroundColor: isDark ? colors.surfaceContainerLow : colors.surface,
                borderColor: colors.borderDefault,
              },
            ]}
          >
            <AppIcon name="search" size={20} color={colors.muted} style={{ marginRight: Spacing.sm }} />
            <TextInput
              style={[
                styles.searchInput,
                Typography.bodyMd,
                { color: colors.textPrimary },
              ]}
              placeholder="Search destination"
              placeholderTextColor={colors.muted}
              value={query}
              onChangeText={handleQueryChange}
              autoFocus={false}
              clearButtonMode="while-editing"
              accessibilityLabel="Search destination"
            />
            {searching && (
              <ActivityIndicator size="small" color={colors.cobalt} style={{ marginRight: Spacing.xs }} />
            )}
          </View>

          {/* Results, route preview and drive size share one scroll
              area; Start driving stays pinned below it, so it is on
              screen at every phone size and text size. */}
          <ScrollView
            style={styles.scrollArea}
            contentContainerStyle={styles.scrollContent}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            {error && (
              <Text style={[Typography.bodySm, { color: colors.error, marginBottom: Spacing.sm }]}>
                {error}
              </Text>
            )}

            {noMatches && !searching && (
              <Text style={[Typography.bodyMd, { color: colors.textSecondary, marginBottom: Spacing.md }]}>
                No places found. Check the spelling or your connection.
              </Text>
            )}

            {(selected ? [selected] : results).map((item) => {
                const isSelected = selected !== null;
                let distText = '';
                if (userLocation) {
                  const dMeters = getDistanceMeters(userLocation, {
                    latitude: item.lat,
                    longitude: item.lng,
                  });
                  // This is straight-line distance, NOT road distance — label it as such
                  // and keep one decimal. Rounding to whole km made the app look
                  // badly inaccurate next to Google Maps' road distance.
                  distText =
                    dMeters >= 1000
                      ? `~${(dMeters / 1000).toFixed(1)} km straight line`
                      : `~${Math.round(dMeters)} m straight line`;
                }

                return (
                  <Pressable
                    key={`${item.lat}_${item.lng}_${item.name}`}
                    onPress={() => {
                      // Only the pick stays listed; tap it for the rest.
                      setSelected(isSelected ? null : item);
                      setPreviewRoute(null);
                      setPreviewRouteId(null);
                      setQuery(item.name);
                      Keyboard.dismiss();
                    }}
                    style={({ pressed }) => [
                      styles.resultRow,
                      {
                        backgroundColor: isSelected
                          ? isDark
                            ? 'rgba(77, 116, 255, 0.15)'
                            : 'rgba(27, 70, 245, 0.08)'
                          : isDark
                          ? colors.surfaceContainerLow
                          : colors.surface,
                        borderColor: isSelected ? colors.cobalt : colors.borderSubtle,
                        opacity: pressed ? 0.85 : 1,
                      },
                    ]}
                  >
                    <View
                      style={[
                        styles.iconTile,
                        {
                          backgroundColor: isDark
                            ? colors.surfaceContainerHigh
                            : colors.surfaceContainer,
                        },
                      ]}
                    >
                      <AppIcon
                        name="destination"
                        size={20}
                        color={isSelected ? colors.cobalt : colors.muted}
                      />
                    </View>

                    <View style={styles.resultTextContainer}>
                      <Text
                        style={[
                          Typography.titleMd,
                          { color: colors.textPrimary },
                        ]}
                        numberOfLines={1}
                      >
                        {item.name}
                      </Text>
                      {item.displayName ? (
                        <Text
                          style={[
                            Typography.bodySm,
                            { color: colors.textSecondary, marginTop: 2 },
                          ]}
                          numberOfLines={1}
                        >
                          {item.displayName}
                        </Text>
                      ) : null}
                      {/* Own line: beside the name it cut names short. */}
                      {distText ? (
                        <Text style={[Typography.labelSm, { color: colors.textSecondary, marginTop: 2 }]}>
                          {distText}
                        </Text>
                      ) : null}
                    </View>

                  </Pressable>
                );
            })}

          {/* Route preview: alternatives on the map, selectable before starting */}
          {selected && userLocation && (
            <View style={{ marginBottom: Spacing.md }}>
              {previewLoading && !previewRoute ? (
                <View style={{ height: 200, alignItems: 'center', justifyContent: 'center' }}>
                  <ActivityIndicator size="small" color={colors.cobalt} />
                  <Text style={[Typography.bodySm, { color: colors.textSecondary, marginTop: Spacing.xs }]}>
                    Finding routes…
                  </Text>
                </View>
              ) : previewRoute ? (
                <>
                  <DriveMap
                    myLocation={userLocation}
                    destination={{ name: selected.name, lat: selected.lat, lng: selected.lng }}
                    routeGeometry={
                      previewRoute.alternatives?.find((r) => r.id === previewRouteId)?.geometry ??
                      previewRoute.geometry
                    }
                    alternativeRoutes={previewRoute.alternatives}
                    selectedRouteId={previewRouteId ?? undefined}
                    onSelectRoute={(route) => {
                      if (route.id === previewRouteId) return;
                      if (!createGuard.tryAcquire('preview-route', 300)) return;
                      setPreviewRouteId(route.id);
                      setPreferredRouteId(route.id);
                    }}
                    focusedTarget="destination"
                    mapStyleUrl={activeMapStyleUrl}
                    activeMapStyleId={activeMapStyle.id}
                    onSelectMapStyle={selectMapStyle}
                    onCycleMapStyle={cycleMapStyle}
                    style={{ height: 220, borderRadius: BorderRadius.lg, overflow: 'hidden' }}
                  />
                  <Text style={[Typography.bodySm, { color: colors.textSecondary, marginTop: Spacing.xs }]}>
                    {(() => {
                      const active =
                        previewRoute.alternatives?.find((r) => r.id === previewRouteId) ??
                        previewRoute.alternatives?.[0];
                      const dist = active?.distanceMeters ?? previewRoute.distanceMeters;
                      return `${(dist / 1000).toFixed(1)} km by road — tap another route on the map to switch`;
                    })()}
                  </Text>
                </>
              ) : (
                <Text style={[Typography.bodySm, { color: colors.textSecondary }]}>
                  Couldn't load route options — you'll still get a route once the drive starts.
                </Text>
              )}
            </View>
          )}

          {/* Drivers selector (start mode): Compact C named rows
              (user pick 2026-12-30) — Pair/Trio/Group/Full convoy
              slim 56dp rows. 2 default, up to 5. Group drives share
              exact live location — said plainly before code exists. */}
          {mode === 'start' && !routeSessionId && !typing && (
            <View style={styles.driversSelector}>
              <Text
                style={[
                  Typography.labelMd,
                  { color: colors.textSecondary, marginBottom: Spacing.xs },
                ]}
              >
                Drivers in this drive
              </Text>
              <View style={styles.driversRows}>
                {DRIVER_COUNT_OPTIONS.map((opt) => {
                  const active = maxParticipants === opt.count;
                  return (
                    <Pressable
                      key={opt.count}
                      onPress={() => setMaxParticipants(opt.count)}
                      disabled={loading}
                      style={({ pressed }) => [
                        styles.driverCountRow,
                        {
                          backgroundColor: active
                            ? isDark
                              ? 'rgba(79,124,255,0.16)'
                              : 'rgba(27,70,245,0.08)'
                            : isDark
                              ? colors.surfaceContainerLow
                              : colors.surface,
                          borderColor: active ? colors.cobalt : colors.borderDefault,
                          opacity: pressed ? 0.8 : 1,
                        },
                      ]}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      accessibilityLabel={`${opt.name}, ${opt.count} drivers, ${opt.desc}`}
                    >
                      <View style={styles.driverAvatars}>
                        {DRIVER_DOT_COLORS.slice(0, opt.count).map((c, i) => (
                          <View
                            key={i}
                            style={[
                              styles.driverDot,
                              {
                                backgroundColor: c,
                                borderColor: isDark ? '#070B1D' : '#FFFFFF',
                                marginLeft: i === 0 ? 0 : -7,
                              },
                            ]}
                          />
                        ))}
                      </View>
                      <View style={styles.driverRowText}>
                        <Text
                          style={[
                            Typography.labelMd,
                            { color: colors.textPrimary, fontWeight: '700' },
                          ]}
                        >
                          {opt.name} · {opt.count}
                        </Text>
                        <Text
                          style={[Typography.bodySm, { color: colors.textSecondary }]}
                        >
                          {opt.desc}
                        </Text>
                      </View>
                      <View
                        style={[
                          styles.driverCheck,
                          {
                            backgroundColor: active ? colors.cobalt : 'transparent',
                            borderColor: active ? colors.cobalt : colors.borderDefault,
                          },
                        ]}
                      >
                        {active ? (
                          <AppIcon name="confirm" size={12} color="#FFFFFF" />
                        ) : null}
                      </View>
                    </Pressable>
                  );
                })}
              </View>
              <Text
                style={[
                  Typography.bodySm,
                  { color: colors.textSecondary, marginTop: Spacing.xs },
                ]}
              >
                {GROUP_LOCATION_CONSENT}
              </Text>
            </View>
          )}
          </ScrollView>

          {/* Bottom Actions */}
          {!cramped && <View style={styles.bottomArea}>
            {!typing && <AppButton
              title="Skip for now"
              size="md"
              variant="ghost"
              fullWidth
              disabled={loading || createGuard.isBusy('start-drive')}
              onPress={() => proceedToDrive(null)}
              accessibilityLabel="Skip for now"
              style={{ marginBottom: Spacing.xs }}
            />}

            <AppButton
              title="Start driving"
              size="lg"
              variant="primary"
              fullWidth
              loading={loading}
              disabled={loading || createGuard.isBusy('start-drive')}
              onPress={() => proceedToDrive(selected)}
              accessibilityLabel="Start driving"
            />
          </View>}
        </View>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  keyboardContainer: {
    flex: 1,
  },
  content: {
    flex: 1,
    paddingHorizontal: 26,
    paddingTop: Spacing.md,
    paddingBottom: Spacing.lg,
  },
  topBar: {
    height: 48,
    flexDirection: 'row',
    alignItems: 'center',
  },
  themeToggleBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: -Spacing.xs,
  },
  header: {
    marginBottom: Spacing.lg,
  },
  searchPill: {
    flexDirection: 'row',
    alignItems: 'center',
    height: 52,
    borderRadius: BorderRadius.pill,
    paddingHorizontal: Spacing.lg,
    borderWidth: 1,
    marginBottom: Spacing.md,
  },
  searchInput: {
    flex: 1,
    height: '100%',
    padding: 0,
  },
  scrollArea: {
    flex: 1,
  },
  scrollContent: {
    paddingVertical: Spacing.xs,
  },
  resultRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: Spacing.md,
    paddingHorizontal: Spacing.md,
    borderRadius: BorderRadius.lg,
    borderWidth: 1,
    marginBottom: Spacing.sm,
  },
  iconTile: {
    width: 38,
    height: 38,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: Spacing.md,
  },
  resultTextContainer: {
    flex: 1,
    marginRight: Spacing.sm,
  },
  driversSelector: {
    marginBottom: Spacing.md,
  },
  driversRows: {
    gap: Spacing.sm,
  },
  driverCountRow: {
    height: 56,
    borderRadius: 18,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
  },
  driverAvatars: {
    flexDirection: 'row',
    // Fixed column: names line up on every row (mockup 1).
    width: 84,
  },
  driverDot: {
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 2,
  },
  driverRowText: {
    flex: 1,
  },
  driverCheck: {
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  bottomArea: {
    paddingTop: Spacing.xs,
    paddingBottom: Spacing.sm,
  },
});
