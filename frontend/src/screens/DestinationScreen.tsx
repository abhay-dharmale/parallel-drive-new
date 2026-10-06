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
import { Colors, Typography, Spacing, BorderRadius, GradientCTA } from '../utils/tokens';
import { searchPlaces, GeocodingResult } from '../services/geocodingService';
import { authFetch } from '../services/supabaseClient';
import {
  useAppDispatch,
  useAppState,
  useSetupChannel,
} from '../context/AppContext';

type Props = {
  navigation: NativeStackNavigationProp<RootStackParamList, 'Destination'>;
  route: RouteProp<RootStackParamList, 'Destination'>;
};

export default function DestinationScreen({ navigation, route }: Props): React.ReactElement {
  const { displayName, sessionId: routeSessionId, mode } = route.params;
  const dispatch = useAppDispatch();
  const appState = useAppState();
  const setupChannel = useSetupChannel();

  const [query, setQuery] = useState('');
  const [results, setResults] = useState<GeocodingResult[]>([]);
  const [selected, setSelected] = useState<GeocodingResult | null>(null);
  const [searching, setSearching] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Prevent double-submit if user taps CTA twice quickly
  const isSubmittingRef = useRef(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const handleQueryChange = useCallback((text: string) => {
    setQuery(text);
    setSelected(null);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (text.trim().length < 2) { setResults([]); return; }
    debounceRef.current = setTimeout(async () => {
      setSearching(true);
      const places = await searchPlaces(text);
      setResults(places);
      setSearching(false);
    }, 350);
  }, []);

  const handleSelectPlace = useCallback((place: GeocodingResult) => {
    setSelected(place);
    setQuery(place.name);
    setResults([]);
  }, []);

  const handleStart = useCallback(async (skipDestination = false) => {
    if (isSubmittingRef.current) return; // prevent double-tap
    isSubmittingRef.current = true;
    setLoading(true);
    setError(null);

    try {
      let finalSessionId = routeSessionId;
      // Fallback: user ID from app state or from API response
      let finalUserId = appState.user?.id ?? '';

      // ── Start mode: create session + set up Realtime channel ──────────────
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
          setError(data.error ?? 'Failed to create session');
          return;
        }

        finalSessionId = data.sessionId ?? '';
        finalUserId = data.userId ?? finalUserId;

        dispatch({
          type: 'SET_USER',
          payload: { id: finalUserId, displayName },
        });
        dispatch({
          type: 'SET_SESSION',
          payload: { id: finalSessionId, code: data.code ?? '', status: 'waiting' },
        });

        // Set up Realtime channel for the creator only here (single point)
        const channel = setupChannel(finalSessionId, finalUserId);
        if (!channel) {
          throw new Error('Could not establish the drive realtime channel');
        }
      }

      // ── Join mode ─────────────────────────────────────────────────────────
      // Channel was already set up in JoinScreen→AppContext postgres_changes handler.
      // Do NOT call setupChannel here again — it would tear down the first channel
      // and kill any in-flight location tracking.

      // The backend already upserts the authenticated user during session
      // creation/join. Avoid a second Supabase network round-trip here:
      // a transient auth/profile request must never turn a successfully created
      // session into a visible "Something went wrong" state.

      if (!finalSessionId || !finalUserId) {
        throw new Error('Session creation returned incomplete data');
      }

      // ── Store optional destination ────────────────────────────────────────
      if (!skipDestination && selected) {
        dispatch({
          type: 'SET_MY_DESTINATION',
          payload: { name: selected.name, lat: selected.lat, lng: selected.lng },
        });
      }

      navigation.replace('ActiveDrive');
    } catch (err) {
      console.error('[destination] error:', err);
      setError('Something went wrong. Please try again.');
    } finally {
      setLoading(false);
      isSubmittingRef.current = false;
    }
  }, [routeSessionId, mode, displayName, selected, dispatch, navigation, appState.user, setupChannel]);

  return (
    <SafeAreaView style={styles.container} edges={['top', 'bottom']}>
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
            <Text style={styles.backText}>← Back</Text>
          </TouchableOpacity>

          <Text style={styles.heading}>Where are you headed?</Text>
          <Text style={styles.subtitle}>
            Optional — helps estimate arrival time for your partner.
          </Text>

          {/* Search input */}
          <View style={styles.searchBox}>
            <TextInput
              style={styles.input}
              placeholder="Search a destination..."
              placeholderTextColor={Colors.outline}
              value={query}
              onChangeText={handleQueryChange}
              autoCapitalize="words"
              returnKeyType="search"
              accessibilityLabel="Search for a destination"
            />
            {searching && (
              <ActivityIndicator
                style={styles.searchIndicator}
                color={Colors.primary}
                size="small"
              />
            )}
          </View>

          {/* Autocomplete results */}
          {results.length > 0 && (
            <FlatList
              data={results}
              keyExtractor={(item) => `${item.lat}-${item.lng}`}
              style={styles.resultsList}
              keyboardShouldPersistTaps="handled"
              removeClippedSubviews
              maxToRenderPerBatch={5}
              renderItem={({ item }) => (
                <TouchableOpacity
                  style={styles.resultItem}
                  onPress={() => handleSelectPlace(item)}
                  activeOpacity={0.75}
                >
                  <Text style={styles.resultName}>{item.name}</Text>
                  <Text style={styles.resultFull} numberOfLines={1}>
                    {item.displayName}
                  </Text>
                </TouchableOpacity>
              )}
            />
          )}

          {/* Selected destination chip */}
          {selected && (
            <View style={styles.selectedChip}>
              <Text style={styles.selectedEmoji}>📍</Text>
              <Text style={styles.selectedName} numberOfLines={1}>
                {selected.name}
              </Text>
              <TouchableOpacity
                onPress={() => { setSelected(null); setQuery(''); }}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              >
                <Text style={styles.clearChip}>✕</Text>
              </TouchableOpacity>
            </View>
          )}

          {error && (
            <View style={styles.errorBox}>
              <Text style={styles.errorText}>{error}</Text>
            </View>
          )}

          {/* Actions */}
          <View style={styles.ctaArea}>
            <TouchableOpacity
              onPress={() => handleStart(true)}
              style={styles.skipButton}
              disabled={loading}
            >
              <Text style={styles.skipText}>Skip — no destination</Text>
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
                >
                  <Text style={styles.ctaText}>
                    {mode === 'start' ? 'Start Driving' : 'Begin Drive'}
                  </Text>
                </LinearGradient>
              ) : (
                <View style={[styles.ctaButton, styles.ctaDisabledBg]}>
                  <ActivityIndicator color={Colors.primary} size="small" />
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
  container: { flex: 1, backgroundColor: Colors.background },
  content: {
    flex: 1,
    paddingHorizontal: Spacing.xl,
    paddingTop: Spacing.lg,
    paddingBottom: Spacing.xl,
  },
  backButton: { marginBottom: Spacing.xl },
  backText: { ...Typography.bodyMd, color: Colors.primary },
  heading: { ...Typography.headlineLg, color: Colors.onBackground, marginBottom: Spacing.sm },
  subtitle: { ...Typography.bodyMd, color: Colors.onSurfaceVariant, marginBottom: Spacing.lg },
  searchBox: { position: 'relative', marginBottom: Spacing.md },
  input: {
    ...Typography.bodyLg,
    color: Colors.onSurface,
    backgroundColor: Colors.surfaceContainerLow,
    borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.md + 2,
    paddingRight: 48,
  },
  searchIndicator: {
    position: 'absolute',
    right: Spacing.md,
    top: '50%',
    transform: [{ translateY: -10 }],
  },
  resultsList: {
    backgroundColor: Colors.surfaceContainerLowest,
    borderRadius: BorderRadius.lg,
    maxHeight: 220,
    marginBottom: Spacing.md,
  },
  resultItem: { paddingHorizontal: Spacing.lg, paddingVertical: Spacing.md },
  resultName: { ...Typography.bodyMd, color: Colors.onSurface, fontFamily: 'PlusJakartaSans_600SemiBold' },
  resultFull: { ...Typography.bodySm, color: Colors.onSurfaceVariant, marginTop: 2 },
  selectedChip: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: Colors.surfaceContainer,
    borderRadius: BorderRadius.full,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
    gap: Spacing.sm,
    alignSelf: 'flex-start',
    marginBottom: Spacing.lg,
    maxWidth: '90%',
  },
  selectedEmoji: { fontSize: 14 },
  selectedName: { ...Typography.labelLg, color: Colors.primary, flex: 1 },
  clearChip: { ...Typography.labelMd, color: Colors.outline },
  errorBox: {
    backgroundColor: Colors.errorContainer,
    borderRadius: BorderRadius.md,
    padding: Spacing.md,
    marginBottom: Spacing.lg,
  },
  errorText: { ...Typography.bodyMd, color: Colors.error },
  ctaArea: { marginTop: 'auto', gap: Spacing.md },
  skipButton: { alignItems: 'center', paddingVertical: Spacing.sm },
  skipText: { ...Typography.bodyMd, color: Colors.onSurfaceVariant },
  ctaWrapper: { borderRadius: BorderRadius.xl, overflow: 'hidden' },
  ctaDisabled: { opacity: 0.6 },
  ctaButton: { paddingVertical: Spacing.lg, alignItems: 'center', borderRadius: BorderRadius.xl },
  ctaDisabledBg: { backgroundColor: Colors.surfaceContainerHigh },
  ctaText: { ...Typography.titleMd, color: Colors.onPrimary, fontSize: 17 },
});
