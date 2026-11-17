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
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RouteProp } from '@react-navigation/native';
import { RootStackParamList } from '../navigation/RootNavigator';
import { Typography, Spacing, BorderRadius } from '../utils/tokens';
import { useTheme } from '../utils/theme';
import { searchPlaces, GeocodingResult } from '../services/geocodingService';
import { authFetch, supabase } from '../services/supabaseClient';
import { saveActiveSession } from '../services/sessionStorage';
import { getDistanceMeters } from '../services/routingService';
import {
  useAppDispatch,
  useAppState,
  useSetupChannel,
  useChannel,
  broadcastDestinationSet,
  DestinationData,
} from '../context/AppContext';
import AppIcon from '../components/AppIcon';

type Props = {
  navigation: NativeStackNavigationProp<RootStackParamList, 'Destination'>;
  route: RouteProp<RootStackParamList, 'Destination'>;
};

export default function DestinationScreen({ navigation, route }: Props): React.ReactElement {
  const { colors, isDark } = useTheme();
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
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isSubmittingRef = useRef(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const userLocation = appState.myLocation;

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

  const proceedToDrive = useCallback(
    async (destinationResult: GeocodingResult | null) => {
      if (isSubmittingRef.current) return;
      isSubmittingRef.current = true;
      setLoading(true);
      setError(null);

      try {
        let activeSessionId = routeSessionId;

        // Start mode: create session via backend if not already created
        if (mode === 'start' && !activeSessionId) {
          const resp = await authFetch('/api/sessions/create', {
            method: 'POST',
            body: JSON.stringify({ displayName }),
          });

          if (!resp.ok) {
            const errData = await resp.json().catch(() => ({}));
            throw new Error((errData as any).error || 'Failed to create drive');
          }

          const data = await resp.json();
          const finalSessionId = data.sessionId || data.id;
          const finalUserId = data.userId || data.creatorId;
          activeSessionId = finalSessionId;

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

          await saveActiveSession({
            version: 1,
            sessionId: finalSessionId,
            role: 'creator',
            userId: finalUserId,
            createdAt: data.createdAt || new Date().toISOString(),
          });

          setupChannel(finalSessionId, finalUserId);
        }

        // Apply selected destination
        if (destinationResult) {
          const destPayload: DestinationData = {
            name: destinationResult.name,
            lat: destinationResult.lat,
            lng: destinationResult.lng,
          };

          dispatch({
            type: 'SET_MY_DESTINATION',
            payload: destPayload,
          });

          const channel = existingChannel || (activeSessionId ? setupChannel(activeSessionId, appState.user?.id || '') : null);
          if (channel) {
            broadcastDestinationSet(channel, destPayload, displayName, appState.user?.id || '');
          }

          if (activeSessionId) {
            try {
              await supabase
                .from('sessions')
                .update({
                  destination_name: destinationResult.name,
                  destination_lat: destinationResult.lat,
                  destination_lng: destinationResult.lng,
                })
                .eq('id', activeSessionId);
            } catch {}
          }
        }

        navigation.navigate('ActiveDrive');
      } catch (err) {
        setError((err as Error).message || 'Failed to set up drive');
        setLoading(false);
        isSubmittingRef.current = false;
      }
    },
    [
      routeSessionId,
      mode,
      displayName,
      dispatch,
      setupChannel,
      existingChannel,
      appState.user?.id,
      navigation,
    ]
  );

  return (
    <SafeAreaView
      style={[styles.container, { backgroundColor: colors.background }]}
      edges={['top', 'bottom']}
    >
      <KeyboardAvoidingView
        style={styles.keyboardContainer}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <View style={styles.content}>
          {/* Top Bar with Back Chevron */}
          <View style={styles.topBar}>
            <TouchableOpacity
              onPress={() => navigation.goBack()}
              style={styles.backButton}
              hitSlop={{ top: 12, left: 12, right: 12, bottom: 12 }}
              accessibilityRole="button"
              accessibilityLabel="Back"
            >
              <AppIcon name="back" size={24} color={colors.onBackground} />
            </TouchableOpacity>
          </View>

          {/* Heading */}
          <View style={styles.header}>
            <Text style={[styles.heading, { color: colors.onBackground }]}>
              Where to?
            </Text>
            <Text style={[styles.subtitle, { color: colors.onSurfaceVariant }]}>
              Optional. Gives you both an arrival time.
            </Text>
          </View>

          {/* Pill Search Field */}
          <View
            style={[
              styles.searchPill,
              {
                backgroundColor: isDark ? colors.surface : colors.surface,
                borderColor: colors.line,
              },
            ]}
          >
            <AppIcon name="search" size={20} color={colors.outline} style={{ marginRight: 8 }} />
            <TextInput
              style={[
                styles.searchInput,
                { color: colors.onBackground },
              ]}
              placeholder="Search destination"
              placeholderTextColor={colors.outline}
              value={query}
              onChangeText={handleQueryChange}
              autoFocus={false}
              clearButtonMode="while-editing"
              accessibilityLabel="Search destination"
            />
            {searching && (
              <ActivityIndicator size="small" color={colors.cobalt} style={{ marginRight: 8 }} />
            )}
          </View>

          {/* Results List */}
          <View style={styles.resultsContainer}>
            {error && (
              <Text style={[styles.errorText, { color: colors.error }]}>{error}</Text>
            )}

            <FlatList
              data={results}
              keyExtractor={(item) => `${item.lat}_${item.lng}_${item.name}`}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
              renderItem={({ item }) => {
                const isSelected = selected?.name === item.name;
                let distText = '';
                if (userLocation) {
                  const dMeters = getDistanceMeters(userLocation, {
                    latitude: item.lat,
                    longitude: item.lng,
                  });
                  distText = dMeters >= 1000 ? `${Math.round(dMeters / 1000)} km` : `${Math.round(dMeters)} m`;
                }

                return (
                  <TouchableOpacity
                    onPress={() => {
                      setSelected(item);
                      setQuery(item.name);
                    }}
                    activeOpacity={0.7}
                    style={[
                      styles.resultRow,
                      {
                        backgroundColor: isSelected
                          ? isDark
                            ? 'rgba(77, 116, 255, 0.15)'
                            : 'rgba(27, 70, 245, 0.08)'
                          : 'transparent',
                        borderColor: isSelected ? colors.cobalt : colors.line,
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
                        color={isSelected ? colors.cobalt : colors.outline}
                      />
                    </View>

                    <View style={styles.resultTextContainer}>
                      <Text
                        style={[
                          styles.placeName,
                          { color: colors.onBackground },
                        ]}
                        numberOfLines={1}
                      >
                        {item.name}
                      </Text>
                      {item.displayName ? (
                        <Text
                          style={[
                            styles.subLabel,
                            { color: colors.onSurfaceVariant },
                          ]}
                          numberOfLines={1}
                        >
                          {item.displayName}
                        </Text>
                      ) : null}
                    </View>

                    {distText ? (
                      <Text style={[styles.distText, { color: colors.onSurfaceVariant }]}>
                        {distText}
                      </Text>
                    ) : null}
                  </TouchableOpacity>
                );
              }}
            />
          </View>

          {/* Bottom Actions */}
          <View style={styles.bottomArea}>
            <TouchableOpacity
              onPress={() => proceedToDrive(null)}
              disabled={loading}
              activeOpacity={0.7}
              style={styles.skipButton}
              accessibilityRole="button"
              accessibilityLabel="Skip for now"
            >
              <Text style={[styles.skipText, { color: colors.onSurfaceVariant }]}>
                Skip for now
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              onPress={() => proceedToDrive(selected)}
              disabled={loading}
              activeOpacity={0.88}
              style={[
                styles.primaryButton,
                {
                  backgroundColor: colors.cobalt,
                  shadowColor: colors.cobalt,
                },
              ]}
              accessibilityRole="button"
              accessibilityLabel="Start driving"
            >
              {loading ? (
                <ActivityIndicator color="#FFFFFF" size="small" />
              ) : (
                <Text style={styles.primaryButtonText}>Start driving</Text>
              )}
            </TouchableOpacity>
          </View>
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
    justifyContent: 'center',
  },
  backButton: {
    width: 44,
    height: 44,
    justifyContent: 'center',
  },
  backChevron: {
    fontSize: 34,
    fontWeight: '300',
    lineHeight: 36,
  },
  header: {
    marginBottom: Spacing.lg,
  },
  heading: {
    ...Typography.screenTitle,
    marginBottom: Spacing.xs,
  },
  subtitle: {
    ...Typography.secondary2027,
  },
  searchPill: {
    flexDirection: 'row',
    alignItems: 'center',
    height: 56,
    borderRadius: BorderRadius.pill,
    paddingHorizontal: 16,
    borderWidth: 1,
    marginBottom: Spacing.md,
  },
  searchIcon: {
    fontSize: 16,
    marginRight: 10,
  },
  searchInput: {
    flex: 1,
    fontSize: 16,
    fontWeight: '500',
  },
  resultsContainer: {
    flex: 1,
    marginVertical: Spacing.xs,
  },
  resultRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    paddingHorizontal: 12,
    borderRadius: BorderRadius.tile,
    borderWidth: 1,
    marginBottom: 8,
  },
  iconTile: {
    width: 38,
    height: 38,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 12,
  },
  pinIcon: {
    fontSize: 18,
  },
  resultTextContainer: {
    flex: 1,
    marginRight: 8,
  },
  placeName: {
    fontSize: 16,
    fontWeight: '600',
    letterSpacing: -0.2,
    marginBottom: 2,
  },
  subLabel: {
    fontSize: 13,
    letterSpacing: -0.1,
  },
  distText: {
    fontSize: 14,
    fontWeight: '500',
  },
  errorText: {
    fontSize: 14,
    marginBottom: Spacing.sm,
    textAlign: 'center',
  },
  bottomArea: {
    paddingTop: Spacing.sm,
    paddingBottom: Spacing.sm,
  },
  skipButton: {
    alignItems: 'center',
    paddingVertical: Spacing.sm,
    marginBottom: Spacing.xs,
  },
  skipText: {
    fontSize: 15,
    fontWeight: '500',
    letterSpacing: -0.1,
  },
  primaryButton: {
    height: 58,
    borderRadius: BorderRadius.pill,
    alignItems: 'center',
    justifyContent: 'center',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.25,
    shadowRadius: 18,
    elevation: 4,
  },
  primaryButtonText: {
    color: '#FFFFFF',
    fontSize: 18,
    fontWeight: '600',
    letterSpacing: -0.3,
  },
});
