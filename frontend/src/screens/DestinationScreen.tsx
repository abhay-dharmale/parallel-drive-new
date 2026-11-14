import React, { useState, useRef, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TextInput,
  TouchableOpacity,
  FlatList,
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { LinearGradient } from 'expo-linear-gradient';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RouteProp } from '@react-navigation/native';
import { RootStackParamList } from '../navigation/RootNavigator';
import { Typography, Spacing, BorderRadius, GradientCTA } from '../utils/tokens';
import { useTheme } from '../utils/theme';
import { searchPlaces, GeocodingResult } from '../services/geocodingService';
import { authFetch, supabase } from '../services/supabaseClient';
import { saveActiveSession } from '../services/sessionStorage';
import {
  useAppDispatch,
  useAppState,
  useSetupChannel,
  useChannel,
  broadcastDestinationSet,
} from '../context/AppContext';

type Props = {
  navigation: NativeStackNavigationProp<RootStackParamList, 'Destination'>;
  route: RouteProp<RootStackParamList, 'Destination'>;
};

export default function DestinationScreen({ navigation, route }: Props): React.ReactElement {
  const { colors, isDark } = useTheme();
  const { displayName, sessionId: routeSessionId, mode } = route.params;
  const dispatch = useAppDispatch();
  const appState = useAppState();
  const setupChannel = useSetupChannel();
  const existingChannel = useChannel();

  const [query, setQuery] = useState('');
  const [results, setResults] = useState<GeocodingResult[]>([]);
  const [selected, setSelected] = useState<GeocodingResult | null>(null);
  const [searching, setSearching] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isSubmittingRef = useRef(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const handleQueryChange = useCallback((text: string) => {
    setQuery(text);
    setSelected(null);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (text.trim().length < 2) {
      setResults([]);
      return;
    }
    // 250ms debounce
    debounceRef.current = setTimeout(async () => {
      setSearching(true);
      const places = await searchPlaces(text);
      setResults(places);
      setSearching(false);
    }, 250);
  }, []);

  const handleSelectPlace = useCallback((place: GeocodingResult) => {
    setSelected(place);
    setQuery(place.name);
    setResults([]);
  }, []);

  const handleStart = useCallback(
    async (skipDestination = false) => {
      if (isSubmittingRef.current) return;
      isSubmittingRef.current = true;
      setLoading(true);
      setError(null);

      try {
        let finalSessionId = routeSessionId;
        let finalUserId = appState.user?.id ?? '';
        let activeChannel = existingChannel;

        // ── Session creation (creator path only) ────────────────
        if (mode === 'start' && !finalSessionId) {
          const response = await authFetch('/api/sessions/create', {
            method: 'POST',
            body: JSON.stringify({ displayName }),
          });
          const data = (await response.json()) as {
            sessionId?: string;
            code?: string;
            userId?: string;
            error?: string;
          };

          if (!response.ok) {
            const errMsg = data.error ?? `Server error (${response.status})`;
            console.error('[destination] session create failed:', response.status, errMsg);
            setError(errMsg);
            return;
          }

          finalSessionId = data.sessionId ?? '';
          finalUserId = data.userId || finalUserId;

          // State Machine Invariant Validation:
          if (!finalSessionId || !data.code || !finalUserId) {
            console.error('[destination] invalid session creation response:', data);
            setError('Server returned incomplete session data. Please try again.');
            return;
          }

          dispatch({
            type: 'SET_USER',
            payload: { id: finalUserId, displayName },
          });
          dispatch({
            type: 'SET_SESSION',
            payload: {
              id: finalSessionId,
              code: data.code,
              status: 'waiting',
            },
          });

          // Setup channel with verified session & user
          const channel = setupChannel(finalSessionId, finalUserId);
          if (!channel) {
            console.error('[destination] setupChannel returned null');
            setError('Failed to establish live session connection. Please try again.');
            return;
          }
          activeChannel = channel;

          // Persist active session context for process-death recovery
          await saveActiveSession({
            version: 1,
            sessionId: finalSessionId,
            role: 'creator',
            userId: finalUserId,
            createdAt: new Date().toISOString(),
          });
        }

        // ── Fire-and-forget background profile sync (non-critical) ────
        if (finalUserId) {
          void Promise.resolve(
            supabase
              .from('users')
              .upsert(
                { id: finalUserId, display_name: displayName },
                { onConflict: 'id' }
              )
          )
            .then((res) => {
              if (res?.error) console.warn('[destination] background profile sync skipped:', res.error.message);
            })
            .catch((err: unknown) => {
              console.warn('[destination] profile sync error:', err);
            });
        }

        // ── Set destination if provided ──────────────────────────
        if (!skipDestination && selected) {
          const destPayload = {
            name: selected.name,
            lat: selected.lat,
            lng: selected.lng,
          };
          dispatch({
            type: 'SET_MY_DESTINATION',
            payload: destPayload,
          });

          // 1. Authoritatively update destination in database
          if (finalSessionId) {
            authFetch(`/api/sessions/${finalSessionId}/destination`, {
              method: 'POST',
              body: JSON.stringify({
                destinationName: selected.name,
                lat: selected.lat,
                lng: selected.lng,
              }),
            }).catch((err) => {
              console.warn('[destination] background destination update failed:', err);
            });
          }

          // 2. Broadcast to Realtime channel
          const ch = activeChannel || existingChannel;
          if (ch) {
            broadcastDestinationSet(
              ch,
              destPayload,
              displayName || 'Driver',
              finalUserId
            );
          }
        }

        // ── Navigate to ActiveDrive ──────────────────────────────
        navigation.replace('ActiveDrive');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error('[destination] handleStart error:', msg);
        if (msg.includes('AbortError') || msg.includes('timeout') || msg.includes('aborted')) {
          setError('Request timed out. Check your connection and try again.');
        } else if (msg.includes('Network request failed') || msg.includes('fetch')) {
          setError('Network error. Check your internet connection and try again.');
        } else {
          setError('Something went wrong. Please try again.');
        }
      } finally {
        setLoading(false);
        isSubmittingRef.current = false;
      }
    },
    [
      routeSessionId,
      mode,
      displayName,
      selected,
      dispatch,
      navigation,
      appState.user,
      setupChannel,
    ]
  );


  return (
    <SafeAreaView
      style={[styles.container, { backgroundColor: colors.background }]}
      edges={['top', 'bottom']}
    >
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        <View style={styles.content}>
          <TouchableOpacity
            onPress={() => navigation.goBack()}
            style={styles.backButton}
            hitSlop={{ top: 10, left: 10, right: 10, bottom: 10 }}
          >
            <Text style={[styles.backText, { color: colors.primary }]}>← Back</Text>
          </TouchableOpacity>

          <Text style={[styles.heading, { color: colors.onBackground }]}>
            Where are you headed?
          </Text>
          <Text style={[styles.subtitle, { color: colors.onSurfaceVariant }]}>
            Optional — helps estimate arrival time for your partner.
          </Text>

          {/* Search input */}
          <View style={styles.searchBox}>
            <TextInput
              style={[
                styles.input,
                {
                  backgroundColor: isDark
                    ? colors.surfaceContainer
                    : colors.surfaceContainerLow,
                  color: colors.onSurface,
                  borderColor: colors.divider,
                },
              ]}
              placeholder="Search a destination..."
              placeholderTextColor={colors.outline}
              value={query}
              onChangeText={handleQueryChange}
              autoCapitalize="words"
              returnKeyType="search"
              accessibilityLabel="Search for a destination"
            />
            {searching && (
              <ActivityIndicator
                style={styles.searchIndicator}
                color={colors.primary}
                size="small"
              />
            )}
          </View>

          {/* Autocomplete results */}
          {results.length > 0 && (
            <FlatList
              data={results}
              keyExtractor={(item) => `${item.lat}-${item.lng}`}
              style={[
                styles.resultsList,
                {
                  backgroundColor: isDark
                    ? colors.surfaceContainerLow
                    : colors.surfaceContainerLowest,
                  borderColor: colors.divider,
                },
              ]}
              keyboardShouldPersistTaps="handled"
              removeClippedSubviews
              maxToRenderPerBatch={5}
              renderItem={({ item }) => (
                <TouchableOpacity
                  style={[
                    styles.resultItem,
                    { borderBottomColor: colors.divider },
                  ]}
                  onPress={() => handleSelectPlace(item)}
                  activeOpacity={0.75}
                >
                  <Text style={[styles.resultName, { color: colors.onSurface }]}>
                    {item.name}
                  </Text>
                  <Text
                    style={[styles.resultFull, { color: colors.onSurfaceVariant }]}
                    numberOfLines={1}
                  >
                    {item.displayName}
                  </Text>
                </TouchableOpacity>
              )}
            />
          )}

          {/* Selected destination chip */}
          {selected && (
            <View
              style={[
                styles.selectedChip,
                {
                  backgroundColor: isDark
                    ? colors.surfaceContainerHigh
                    : colors.surfaceContainer,
                },
              ]}
            >
              <View style={[styles.pinDot, { backgroundColor: colors.primary }]} />
              <Text
                style={[styles.selectedName, { color: colors.primary }]}
                numberOfLines={1}
              >
                {selected.name}
              </Text>
              <TouchableOpacity
                onPress={() => {
                  setSelected(null);
                  setQuery('');
                }}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              >
                <Text style={[styles.clearChip, { color: colors.outline }]}>
                  ✕
                </Text>
              </TouchableOpacity>
            </View>
          )}

          {error && (
            <View
              style={[
                styles.errorBox,
                { backgroundColor: colors.errorContainer },
              ]}
            >
              <Text style={[styles.errorText, { color: colors.error }]}>
                {error}
              </Text>
            </View>
          )}

          {/* Actions */}
          <View style={styles.ctaArea}>
            <TouchableOpacity
              onPress={() => handleStart(true)}
              style={styles.skipButton}
              disabled={loading}
            >
              <Text
                style={[styles.skipText, { color: colors.onSurfaceVariant }]}
              >
                Skip — no destination
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              onPress={() => handleStart(false)}
              activeOpacity={0.85}
              disabled={loading}
              style={[styles.ctaWrapper, loading && styles.ctaDisabled]}
              accessibilityRole="button"
            >
              {!loading ? (
                <LinearGradient
                  colors={GradientCTA.colors}
                  start={GradientCTA.start}
                  end={GradientCTA.end}
                  style={styles.ctaButton}
                  pointerEvents="none"
                >
                  <Text style={styles.ctaText}>
                    {mode === 'start' ? 'Start Driving' : 'Begin Drive'}
                  </Text>
                </LinearGradient>
              ) : (
                <View
                  style={[
                    styles.ctaButton,
                    {
                      backgroundColor: isDark
                        ? colors.surfaceContainerHigh
                        : colors.surfaceContainer,
                    },
                  ]}
                >
                  <ActivityIndicator color={colors.primary} size="small" />
                </View>
              )}
            </TouchableOpacity>
          </View>
        </View>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  container: { flex: 1 },
  content: {
    flex: 1,
    paddingHorizontal: Spacing.xl,
    paddingTop: Spacing.lg,
    paddingBottom: Spacing.xl,
  },
  backButton: { marginBottom: Spacing.xl },
  backText: { ...Typography.bodyMd, fontWeight: '600' },
  heading: {
    ...Typography.headlineLg,
    fontSize: 28,
    fontWeight: '800',
    marginBottom: Spacing.sm,
  },
  subtitle: { ...Typography.bodyMd, marginBottom: Spacing.lg },
  searchBox: { position: 'relative', marginBottom: Spacing.md },
  input: {
    ...Typography.bodyLg,
    borderRadius: BorderRadius.lg,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.md + 2,
    paddingRight: 48,
    borderWidth: 1,
  },
  searchIndicator: {
    position: 'absolute',
    right: Spacing.md,
    top: '50%',
    transform: [{ translateY: -10 }],
  },
  resultsList: {
    borderRadius: BorderRadius.lg,
    maxHeight: 220,
    marginBottom: Spacing.md,
    borderWidth: 1,
  },
  resultItem: {
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.md,
    borderBottomWidth: 1,
  },
  resultName: {
    ...Typography.bodyMd,
    fontWeight: '600',
  },
  resultFull: { ...Typography.bodySm, marginTop: 2 },
  selectedChip: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: BorderRadius.full,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
    gap: Spacing.sm,
    alignSelf: 'flex-start',
    marginBottom: Spacing.lg,
    maxWidth: '90%',
  },
  pinDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  selectedName: { ...Typography.labelLg, flex: 1, fontWeight: '600' },
  clearChip: { ...Typography.labelMd, fontSize: 13 },
  errorBox: {
    borderRadius: BorderRadius.md,
    padding: Spacing.md,
    marginBottom: Spacing.lg,
  },
  errorText: { ...Typography.bodySm, fontWeight: '600' },
  ctaArea: { marginTop: 'auto', gap: Spacing.md },
  skipButton: { alignItems: 'center', paddingVertical: Spacing.sm },
  skipText: { ...Typography.bodyMd, fontWeight: '600' },
  ctaWrapper: { borderRadius: BorderRadius.xl, overflow: 'hidden' },
  ctaDisabled: { opacity: 0.6 },
  ctaButton: {
    paddingVertical: Spacing.lg,
    alignItems: 'center',
    borderRadius: BorderRadius.xl,
  },
  ctaText: {
    ...Typography.titleMd,
    color: '#FFFFFF',
    fontSize: 17,
    fontWeight: '700',
  },
});
