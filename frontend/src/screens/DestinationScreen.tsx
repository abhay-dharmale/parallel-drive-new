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
  const { colors, isDark } = useTheme();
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
            payload: {
              id: finalSessionId,
              code: data.code ?? '',
              status: 'waiting',
            },
          });

          setupChannel(finalSessionId, finalUserId);
        }

        const {
          data: { user: authUser },
        } = await supabase.auth.getUser();
        if (authUser) {
          await supabase
            .from('users')
            .upsert(
              { id: authUser.id, display_name: displayName },
              { onConflict: 'id' }
            );
          dispatch({
            type: 'SET_USER',
            payload: { id: authUser.id, displayName },
          });
        }

        if (!skipDestination && selected) {
          dispatch({
            type: 'SET_MY_DESTINATION',
            payload: {
              name: selected.name,
              lat: selected.lat,
              lng: selected.lng,
            },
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
              <Text style={styles.selectedEmoji}>📍</Text>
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
  selectedEmoji: { fontSize: 14 },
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
